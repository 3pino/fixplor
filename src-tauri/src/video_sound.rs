//! The sound of the video players (muted or not, and the volume), kept while the app runs. A window closed to the tray is
//! created anew, and the other windows have to follow what was set in one of them (src/lib/videoSound.ts).

use std::sync::Mutex;
use tauri::{Emitter, EventTarget, State, WebviewWindow};

const EVENT: &str = "fixplor-video-sound";

#[derive(Clone, Copy, serde::Serialize, serde::Deserialize)]
pub struct VideoSound {
    muted: bool,
    volume: f64,
}

/// None until the user changes it: the players start muted
#[derive(Default)]
pub struct KeptVideoSound(Mutex<Option<VideoSound>>);

#[tauri::command]
pub fn video_sound(kept: State<'_, KeptVideoSound>) -> Option<VideoSound> {
    *kept.0.lock().unwrap()
}

#[tauri::command]
pub fn video_sound_set(window: WebviewWindow, kept: State<'_, KeptVideoSound>, sound: VideoSound) -> Result<(), String> {
    *kept.0.lock().unwrap() = Some(sound);
    // Not back to the window that set it: a late echo would undo what is being dragged there
    let from = window.label();
    window
        .emit_filter(EVENT, sound, |target| matches!(target, EventTarget::WebviewWindow { label } if label != from))
        .map_err(|e| e.to_string())
}
