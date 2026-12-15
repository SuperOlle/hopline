//! Android: the parts of PLATFORM.md that need Android APIs live in the Kotlin plugin
//! `dev.hopline.app.HoplinePlugin` (gen/android/app/src/main/java/dev/hopline/app/).
//! Rust calls it directly; the page never reaches the plugin, only Hopline's own commands.
//! Plugin commands run on the calling thread; the ones that touch the UI move to the UI
//! thread themselves, so Rust awaits them from async commands, never from the main thread.
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::plugin::mobile::PluginInvokeError;
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{AppHandle, Manager, Wry};

use std::ffi::c_void;
use std::sync::{Arc, OnceLock};

use crate::ssh::{Activity, SshCore};

pub struct Bridge(PluginHandle<Wry>);

#[derive(Deserialize)]
pub struct Paths {
    /// Context.getFilesDir(): private to the app.
    pub files: String,
    /// Context.getExternalFilesDir(null): the app's own folder on shared storage (device files).
    pub external: String,
}

#[derive(Deserialize)]
struct Text {
    value: String,
}

#[derive(Deserialize)]
struct Flag {
    value: bool,
}

#[derive(Deserialize)]
pub struct Picked {
    pub uri: Option<String>,
    pub name: Option<String>,
}

#[derive(Deserialize)]
struct Granted {
    granted: bool,
}

#[derive(Deserialize)]
struct Descriptor {
    fd: i32,
}

fn message(error: PluginInvokeError, failure: &str) -> String {
    match error {
        PluginInvokeError::InvokeRejected(rejected) => rejected.message.unwrap_or_else(|| failure.to_string()),
        _ => failure.to_string(),
    }
}

impl Bridge {
    async fn call<T: DeserializeOwned>(&self, command: &str, args: Value, failure: &str) -> Result<T, String> {
        self.0.run_mobile_plugin_async(command, args).await.map_err(|error| message(error, failure))
    }

    /// Called once from setup; the command only reads two folder names.
    pub fn paths(&self) -> Result<Paths, String> {
        let failure = "Hopline could not find its Android folders.";
        self.0.run_mobile_plugin("paths", json!({})).map_err(|error| message(error, failure))
    }

    pub async fn secure_available(&self) -> Result<bool, String> {
        Ok(self.call::<Flag>("secureAvailable", json!({}), "Android Keystore is unavailable.").await?.value)
    }

    /// Same format as the hand-built 1.45 app: `IV(12) || AES-256-GCM(data key) || tag(16)` with
    /// the non-exportable Keystore key `hopline.device-key.v1`. Base64 on both sides.
    pub async fn secure_crypt(&self, value: &str, wrap: bool) -> Result<String, String> {
        let failure = "Android Keystore could not protect or authenticate the device key.";
        Ok(self.call::<Text>("secureCrypt", json!({ "value": value, "wrap": wrap }), failure).await?.value)
    }

    /// Opens the Storage Access Framework picker; `uri` is None when the person cancels.
    pub async fn choose_document(&self, saving: bool, name: &str) -> Result<Picked, String> {
        let args = json!({ "saving": saving, "name": name });
        self.call("chooseDocument", args, "Hopline could not open the file picker.").await
    }

    /// A file the caller owns (the plugin hands over ParcelFileDescriptor.detachFd()).
    pub async fn open_document(&self, uri: &str, write: bool) -> Result<std::fs::File, String> {
        use std::os::unix::io::FromRawFd;
        let args = json!({ "uri": uri, "write": write });
        let descriptor: Descriptor = self.call("openDocument", args, "Hopline could not open the file.").await?;
        if descriptor.fd < 0 {
            return Err("Hopline could not open the file.".into());
        }
        // SAFETY: the plugin detached this descriptor for us; nothing else owns or closes it.
        Ok(unsafe { std::fs::File::from_raw_fd(descriptor.fd) })
    }

    pub async fn leave(&self) -> Result<(), String> {
        self.call::<Value>("leave", json!({}), "Hopline could not leave.").await.map(|_| ())
    }

    pub async fn show_keyboard(&self) -> Result<(), String> {
        self.call::<Value>("showKeyboard", json!({}), "Hopline could not show the keyboard.").await.map(|_| ())
    }

    /// Asks for the notification permission (Android 13+); true when notifications may show.
    pub async fn notification_permission(&self) -> Result<bool, String> {
        let failure = "Hopline could not ask for the notification permission.";
        Ok(self.call::<Granted>("notificationPermission", json!({}), failure).await?.granted)
    }

    /// Facts about the Keystore key (never the key itself), for the emulator end-to-end test.
    pub async fn keystore_info(&self) -> Result<Value, String> {
        self.call("keystoreInfo", json!({}), "Hopline could not read the Keystore key details.").await
    }

    pub async fn open_url(&self, url: &str) -> Result<(), String> {
        self.call::<Value>("openUrl", json!({ "url": url }), "Hopline could not open the browser.").await.map(|_| ())
    }
}

pub fn plugin() -> TauriPlugin<Wry> {
    Builder::new("hopline")
        .setup(|app, api| {
            let handle = api.register_android_plugin("dev.hopline.app", "HoplinePlugin")?;
            app.manage(Bridge(handle));
            Ok(())
        })
        .build()
}

/// The SSH core the notification's Stop all reaches (set once at startup).
static CORE: OnceLock<Arc<SshCore>> = OnceLock::new();

/// Keeps the background service in step with the SSH core: whenever a connection or tunnel
/// opens or closes, the latest counts go to the plugin from one thread of their own (plugin
/// calls block, and the core calls the listener from its tasks).
pub fn watch(app: &AppHandle, core: &Arc<SshCore>) {
    let _ = CORE.set(core.clone());
    let (send, receive) = std::sync::mpsc::channel::<Activity>();
    core.set_listener(Arc::new(move |activity| {
        let _ = send.send(activity);
    }));
    let app = app.clone();
    std::thread::Builder::new()
        .name("hopline-background".into())
        .spawn(move || {
            let mut shown = Activity::default();
            while let Ok(mut activity) = receive.recv() {
                while let Ok(newer) = receive.try_recv() {
                    activity = newer;
                }
                if activity == shown {
                    continue;
                }
                let bridge = app.state::<Bridge>();
                let args = json!({ "tunnels": activity.tunnels, "sessions": activity.sessions });
                match bridge.0.run_mobile_plugin::<Value>("backgroundUpdate", args) {
                    Ok(_) => shown = activity,
                    Err(error) => eprintln!("Hopline could not update the background service: {error:?}"),
                }
            }
        })
        .expect("the background service thread");
}

/// `HoplineNative.stopAll()`, from the notification's Stop all: closes every SSH connection
/// and tunnel; the page is told each connection was stopped.
#[no_mangle]
pub extern "system" fn Java_dev_hopline_app_HoplineNative_stopAll(_env: *mut c_void, _class: *mut c_void) {
    if let Some(core) = CORE.get().cloned() {
        tauri::async_runtime::spawn(async move { core.stop_all("Stopped from the notification.").await });
    }
}
