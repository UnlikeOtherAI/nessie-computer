//! Active login profiles observed from Windows, for SYSTEM installer completion.
use crate::process::{self, Owned, Process};
use std::{collections::BTreeSet, mem::size_of, path::PathBuf};
use windows_sys::Win32::{
    Foundation::HANDLE,
    Security::{GetTokenInformation, TokenUser, TOKEN_USER},
    System::RemoteDesktop::{WTSActive, WTSEnumerateSessionsW, WTSFreeMemory, WTSQueryUserToken},
};

fn token_owner(token: HANDLE) -> Option<String> {
    let mut size = 0;
    unsafe { GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut size) };
    if size == 0 || size > 65_536 {
        return None;
    }
    let mut bytes = vec![0_usize; (size as usize).div_ceil(size_of::<usize>())];
    if unsafe { GetTokenInformation(token, TokenUser, bytes.as_mut_ptr().cast(), size, &mut size) }
        == 0
    {
        return None;
    }
    let user = unsafe { &*bytes.as_ptr().cast::<TOKEN_USER>() };
    crate::sid_to_string(user.User.Sid)
}

/// Each active login: its session, its owner's SID and the owner's token.
/// No account name, profile path, SID or session is supplied by the caller.
fn logins() -> Vec<(u32, String, Owned)> {
    let mut logins = Vec::new();
    if Process::open(std::process::id()).map_or(true, |caller| caller.sid != "S-1-5-18") {
        return logins;
    }
    let mut sessions = std::ptr::null_mut();
    let mut count = 0;
    if unsafe { WTSEnumerateSessionsW(std::ptr::null_mut(), 0, 1, &mut sessions, &mut count) } == 0
    {
        return logins;
    }
    if count <= 1024 && !sessions.is_null() {
        for session in unsafe { std::slice::from_raw_parts(sessions, count as usize) } {
            if session.State != WTSActive || session.SessionId == 0 {
                continue;
            }
            let Ok(owner) = process::session_owner(session.SessionId) else {
                continue;
            };
            let mut token = std::ptr::null_mut();
            if unsafe { WTSQueryUserToken(session.SessionId, &mut token) } == 0 {
                continue;
            }
            let token = Owned(token);
            if token_owner(token.0).as_deref() != Some(owner.as_str()) {
                continue;
            }
            logins.push((session.SessionId, owner, token));
        }
    }
    if !sessions.is_null() {
        unsafe { WTSFreeMemory(sessions.cast()) };
    }
    logins
}

pub(super) fn active() -> BTreeSet<(PathBuf, String)> {
    logins()
        .into_iter()
        .filter_map(|(_, owner, token)| {
            process::token_profile(token.0).ok().map(|profile| (profile, owner))
        })
        .collect()
}

/// The session and owner of each active login, for the app keeper.
pub(super) fn sessions() -> Vec<(u32, String)> {
    logins().into_iter().map(|(session, owner, _)| (session, owner)).collect()
}

/// How long ago the person signed in to that session, from the two clock
/// readings Windows keeps for it. `None` when Windows does not say.
pub(super) fn signed_in_for(session: u32) -> Option<std::time::Duration> {
    use windows_sys::Win32::System::RemoteDesktop::{
        WTSQuerySessionInformationW, WTSSessionInfo, WTSINFOW,
    };
    let mut pointer = std::ptr::null_mut();
    let mut length = 0;
    if unsafe {
        WTSQuerySessionInformationW(
            std::ptr::null_mut(),
            session,
            WTSSessionInfo,
            &mut pointer,
            &mut length,
        )
    } == 0
        || pointer.is_null()
    {
        return None;
    }
    let elapsed = (length as usize >= size_of::<WTSINFOW>())
        .then(|| unsafe { std::ptr::read_unaligned(pointer.cast::<WTSINFOW>()) })
        .filter(|info| info.LogonTime > 0 && info.CurrentTime >= info.LogonTime)
        // Both readings count 100-nanosecond intervals.
        .map(|info| std::time::Duration::from_nanos((info.CurrentTime - info.LogonTime) as u64 * 100));
    unsafe { WTSFreeMemory(pointer.cast()) };
    elapsed
}

#[cfg(test)]
mod tests {
    #[test]
    #[ignore = "requires SYSTEM and an active interactive Windows login; read-only"]
    fn system_completion_resolves_active_login_profiles() {
        assert_eq!(
            super::Process::open(std::process::id()).unwrap().sid,
            "S-1-5-18"
        );
        let profiles = super::active();
        assert!(
            !profiles.is_empty(),
            "SYSTEM must resolve the active login profile"
        );
        for (profile, owner) in &profiles {
            assert!(profile.is_absolute() && profile.is_dir());
            assert!(owner.starts_with("S-1-5-21-") || owner.starts_with("S-1-12-1-"));
        }
        println!(
            "Resolved {} active login profile(s); no files changed",
            profiles.len()
        );
    }

    #[test]
    fn an_ordinary_or_elevated_user_cannot_enumerate_installer_profiles() {
        if super::Process::open(std::process::id()).unwrap().sid != "S-1-5-18" {
            assert!(super::active().is_empty());
        }
    }
}
