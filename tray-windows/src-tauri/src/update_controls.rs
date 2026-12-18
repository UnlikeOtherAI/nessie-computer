//! Machine-wide update settings are available even before a team is connected.
use serde::Deserialize;
use tauri::{AppHandle, Emitter};

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum LocalRequest {
    Status,
    Check,
    Install,
    Automatic { enabled: bool },
    Remind,
}

fn call(request: LocalRequest) -> Result<serde_json::Value, String> {
    let value = match request {
        LocalRequest::Status => serde_json::json!({ "operation": "status" }),
        LocalRequest::Check => serde_json::json!({ "operation": "check" }),
        LocalRequest::Install => serde_json::json!({ "operation": "install" }),
        LocalRequest::Automatic { enabled } => serde_json::json!({ "operation": "automatic", "enabled": enabled }),
        LocalRequest::Remind => serde_json::json!({ "operation": "remind" }),
    };
    #[cfg(windows)]
    return nessie_windows_common::update_channel::call(&value, option_env!("NESSIE_DESKTOP_WINDOWS_SIGNER_EKU"));
    #[cfg(not(windows))]
    { let _ = value; Err("update.coordinator_unavailable".into()) }
}

#[tauri::command]
pub async fn executor_update_control(request: LocalRequest) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || call(request)).await
        .map_err(|_| "update.coordinator_unavailable".to_owned())?
}

const ACTIVE_POLL: std::time::Duration = std::time::Duration::from_secs(15);
const IDLE_POLL: std::time::Duration = std::time::Duration::from_secs(120);

fn poll_interval(status: Option<&serde_json::Value>) -> std::time::Duration {
    let Some(status) = status else {
        return IDLE_POLL;
    };
    if status["draining"] == true
        || matches!(
            status["phase"].as_str(),
            Some("checking" | "downloading" | "waiting" | "installing" | "restarting")
        )
    {
        ACTIVE_POLL
    } else {
        IDLE_POLL
    }
}

pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        let mut announced = None;
        loop {
            let status = call(LocalRequest::Status).ok();
            if let Some(status) = status.as_ref() {
                #[cfg(windows)]
                if status["draining"] == true && status["phase"] == "waiting" {
                    let answer = nessie_windows_common::update_channel::call(
                        &serde_json::json!({"operation":"app_ready"}),
                        option_env!("NESSIE_DESKTOP_WINDOWS_SIGNER_EKU"),
                    );
                    if answer.is_ok_and(|value| value["mayExit"] == true) {
                        // The SYSTEM broker independently proved all runtime
                        // jobs idle and retained this account's restart plan.
                        app.exit(0);
                        return;
                    }
                }
                if status["canInstall"] == true && (status["draining"] != true
                    || status["phase"] == "restarting" && status["installedVersion"] == status["targetVersion"]) {
                    crate::personal_chatgpt::resume_updates();
                }
                let version = status["availableVersion"].as_str();
                let notify = status["notify"] == true && status["automatic"] == false
                    && status["canInstall"] == true && version.is_some();
                if notify && version != announced.as_deref() {
                    announced = version.map(str::to_owned);
                    let handle = app.clone();
                    let status = status.clone();
                    let _ = app.run_on_main_thread(move || {
                        crate::commands::show_status(&handle);
                        let _ = handle.emit_to("status", "tray://section/settings", ());
                        let _ = handle.emit_to("status", "executor://update-available", &status);
                    });
                } else if !notify { announced = None; }
            }
            std::thread::sleep(poll_interval(status.as_ref()));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{poll_interval, ACTIVE_POLL, IDLE_POLL};
    use serde_json::json;

    #[test]
    fn poll_interval_slows_when_updates_are_idle() {
        assert_eq!(poll_interval(None), IDLE_POLL);
        assert_eq!(poll_interval(Some(&json!({"phase":"idle","draining":false}))), IDLE_POLL);
        assert_eq!(poll_interval(Some(&json!({"phase":"failed","draining":false}))), IDLE_POLL);
        assert_eq!(poll_interval(Some(&json!({"phase":"available","draining":false}))), IDLE_POLL);
        assert_eq!(poll_interval(Some(&json!({"phase":"downloading","draining":false}))), ACTIVE_POLL);
        assert_eq!(poll_interval(Some(&json!({"phase":"waiting","draining":true}))), ACTIVE_POLL);
        assert_eq!(poll_interval(Some(&json!({"phase":"idle","draining":true}))), ACTIVE_POLL);
    }
}
