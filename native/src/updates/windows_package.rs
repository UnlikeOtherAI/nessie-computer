//! Authenticated MSI inspection and the fixed privileged installation transaction.
use super::runtime::{runtime, system, wide, ERROR, PIN};
use nessie_executor_updater::{
    catalog::UpdateResult,
    protocol::{Manifest, Target},
};
use nessie_windows_common::{
    release,
    update_admission::{self, Admission},
};
use nessie_windows_provenance::{collect_signature_facts, decide_release_signature};
use std::{
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
fn package(manifest: &Manifest, directory: &Path) -> UpdateResult<PathBuf> {
    let assets = manifest
        .targets
        .get(&Target::WindowsX64Msi)
        .ok_or("update.unsupported_platform")?;
    if assets.len() != 1 || !assets[0].name.ends_with("_x64.msi") {
        return Err("update.invalid_package");
    }
    Ok(directory.join(&assets[0].name))
}
pub fn verify_publishers(manifest: &Manifest, directory: &Path) -> UpdateResult<()> {
    let package = package(manifest, directory)?;
    let _pin = release::pin_protected(&package, false).map_err(|_| "update.invalid_package")?;
    decide_release_signature(PIN, collect_signature_facts(&package))
        .map_err(|_| "update.wrong_publisher")?;
    verify_properties(&manifest.version, |name| msi_property(&package, name))
}

fn verify_properties(
    version: &str,
    mut read: impl FnMut(&str) -> UpdateResult<String>,
) -> UpdateResult<()> {
    for (property, expected) in [
        ("ProductName", "Nessie Computer"),
        ("UpgradeCode", "{9A1C6D2E-4F3B-4A7D-9C1E-2B8F5D6A4E10}"),
        ("ProductVersion", version),
        ("NessieManagedRuntimeGuardVersion", "2"),
        ("NessieAutomaticUpdateProtocol", "1"),
    ] {
        if read(property)? != expected {
            return Err("update.invalid_package");
        }
    }
    Ok(())
}

fn msi_property(path: &Path, property: &str) -> UpdateResult<String> {
    use windows_sys::Win32::System::ApplicationInstallationAndServicing::*;
    struct Handle(u32);
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe {
                MsiCloseHandle(self.0);
            }
        }
    }
    let mut database = 0;
    if unsafe {
        MsiOpenDatabaseW(
            wide(path.as_os_str()).as_ptr(),
            std::ptr::null(),
            &mut database,
        )
    } != 0
    {
        return Err("update.invalid_package");
    }
    let database = Handle(database);
    let sql = wide(std::ffi::OsStr::new(&format!(
        "SELECT `Value` FROM `Property` WHERE `Property`='{property}'"
    )));
    let mut view = 0;
    if unsafe { MsiDatabaseOpenViewW(database.0, sql.as_ptr(), &mut view) } != 0 {
        return Err("update.invalid_package");
    }
    let view = Handle(view);
    if unsafe { MsiViewExecute(view.0, 0) } != 0 {
        return Err("update.invalid_package");
    }
    let mut record = 0;
    if unsafe { MsiViewFetch(view.0, &mut record) } != 0 {
        return Err("update.invalid_package");
    }
    let record = Handle(record);
    let mut buffer = [0_u16; 256];
    let mut length = buffer.len() as u32;
    if unsafe { MsiRecordGetStringW(record.0, 1, buffer.as_mut_ptr(), &mut length) } != 0
        || length > 255
    {
        return Err("update.invalid_package");
    }
    String::from_utf16(&buffer[..length as usize]).map_err(|_| "update.invalid_package")
}

pub fn replace_when_clear(
    manifest: &Manifest,
    directory: &Path,
    begin: &mut dyn FnMut() -> UpdateResult<()>,
) -> UpdateResult<bool> {
    system()?;
    let mut admission = Admission::acquire(true).map_err(|_| "update.admission_busy")?;
    if !nessie_executor_updater::storage::Store::new(crate::updates::host::root()?).installation_enabled()? {
        return Err("update.installation_removed");
    }
    // Resume a crash after Windows committed the package but before the
    // coordinator recorded Restarting. New daemons need no second MSI run.
    if let Ok(current) = runtime() {
        if let Some(version) = &current.version {
            let ordering = nessie_executor_updater::catalog::compare_versions(version, &manifest.version)?;
            if ordering == std::cmp::Ordering::Greater {
                return Err("update.downgrade_refused");
            }
            if ordering == std::cmp::Ordering::Equal
                && current.source_commit.as_deref() != Some(manifest.source_commit.as_str()) {
                return Err("update.version_conflict");
            }
        }
        if current.version.as_deref() == Some(manifest.version.as_str())
            && current.source_commit.as_deref() == Some(manifest.source_commit.as_str())
        {
            admission
                .set_target(Some(current.digest))
                .map_err(|_| "update.state_unavailable")?;
            return Ok(true);
        }
    }
    if !super::clearance::custody_idle()? {
        return Ok(false);
    }
    if !super::clearance::ready(false)? {
        return Ok(false);
    }
    verify_publishers(manifest, directory)?;
    begin()?;
    admission
        .set_target(Some(String::new()))
        .map_err(|_| "update.state_unavailable")?;
    // No command shell, user environment, transform or caller-selected property.
    let system_dir =
        update_admission::known_folder(&windows_sys::Win32::UI::Shell::FOLDERID_System)
            .map_err(|_| ERROR)?;
    let windows = update_admission::known_folder(&windows_sys::Win32::UI::Shell::FOLDERID_Windows)
        .map_err(|_| ERROR)?;
    let temporary = super::runtime::installer_temporary()?;
    let result = Command::new(system_dir.join("msiexec.exe"))
        .args(["/i"])
        .arg(package(manifest, directory)?)
        .args([
            "/qn",
            "/norestart",
            "REBOOT=ReallySuppress",
            "MSIRESTARTMANAGERCONTROL=DisableShutdown",
        ])
        .env_clear()
        .env("SystemRoot", &windows)
        .env("WINDIR", &windows)
        .env("TEMP", &temporary)
        .env("TMP", &temporary)
        .current_dir(&temporary)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|_| "update.installer_failed")?;
    if !matches!(result.code(), Some(0 | 3010)) {
        return Err("update.installer_failed");
    }
    let release = runtime()?;
    if release.version.as_deref() != Some(&manifest.version)
        || release.source_commit.as_deref() != Some(&manifest.source_commit)
    {
        return Err("update.installed_release_unverified");
    }
    admission
        .set_target(Some(release.digest))
        .map_err(|_| "update.state_unavailable")?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::verify_properties;

    #[test]
    fn accepts_the_authored_computer_msi_and_rejects_each_wrong_property() {
        let wxs = include_str!("../../../packaging/windows/nessie-executor.wxs");
        let package = wxs
            .split_once("<Package")
            .unwrap()
            .1
            .split_once('>')
            .unwrap()
            .0;
        let attribute = |key: &str| {
            let prefix = format!(r#"{key}=""#);
            package
                .split_once(prefix.as_str())
                .unwrap()
                .1
                .split_once('"')
                .unwrap()
                .0
        };
        let code = format!("{{{}}}", attribute("UpgradeCode").to_ascii_uppercase());
        let properties = [
            ("ProductName", attribute("Name")),
            ("UpgradeCode", code.as_str()),
            ("ProductVersion", "1.2.3"),
            ("NessieManagedRuntimeGuardVersion", "2"),
            ("NessieAutomaticUpdateProtocol", "1"),
        ];
        let check = |invalid: Option<&str>| {
            verify_properties("1.2.3", |key| {
                if Some(key) == invalid {
                    let wrong = if key == "ProductName" {
                        "Nessie Executor"
                    } else {
                        "0"
                    };
                    return Ok(wrong.to_owned());
                }
                let (_, value) = properties.iter().find(|(name, _)| *name == key).unwrap();
                Ok(value.to_string())
            })
        };
        assert_eq!(check(None), Ok(()));
        for (key, _) in properties {
            assert_eq!(check(Some(key)), Err("update.invalid_package"), "{key}");
        }
    }
}
