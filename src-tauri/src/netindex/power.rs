//! Whether the OS's power saving is on. Where it cannot be asked, it is taken to be off.

/// Windows: the battery saver (energy saver)
#[cfg(windows)]
pub async fn saving() -> bool {
    use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    let mut status = SYSTEM_POWER_STATUS::default();
    // SAFETY: the call only writes the structure given to it
    let read = unsafe { GetSystemPowerStatus(&mut status) };
    read.is_ok() && status.SystemStatusFlag == 1
}

/// Linux: power-profiles-daemon (which GNOME and KDE use) says `power-saver`
#[cfg(target_os = "linux")]
pub async fn saving() -> bool {
    static BUS: tokio::sync::OnceCell<zbus::Connection> = tokio::sync::OnceCell::const_new();
    let Ok(bus) = BUS.get_or_try_init(zbus::Connection::system).await else { return false };
    // its name since 0.20, and the one before
    for (name, path) in [("org.freedesktop.UPower.PowerProfiles", "/org/freedesktop/UPower/PowerProfiles"), ("net.hadess.PowerProfiles", "/net/hadess/PowerProfiles")] {
        let Ok(reply) = bus.call_method(Some(name), path, Some("org.freedesktop.DBus.Properties"), "Get", &(name, "ActiveProfile")).await else { continue };
        let Ok(value) = reply.body().deserialize::<zbus::zvariant::OwnedValue>() else { continue };
        if let Ok(profile) = String::try_from(value) {
            return profile == "power-saver";
        }
    }
    false
}

/// Android: the battery saver
#[cfg(target_os = "android")]
pub async fn saving() -> bool {
    tauri::async_runtime::spawn_blocking(tauri_plugin_fixplor_storage::power_saving).await.ok().and_then(Result::ok).unwrap_or(false)
}

#[cfg(not(any(windows, target_os = "linux", target_os = "android")))]
pub async fn saving() -> bool {
    false
}
