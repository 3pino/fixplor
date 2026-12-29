//! The jump index of the network places, kept outside the window: a new window and the next start search it at
//! once. The web side (`src/lib/networkJumpIndex.ts`) reads the places, and says what to keep of each and when to drop
//! it. Here it is only held and saved (`cache/network-index.json`, for the current user only: it holds file names).

use serde_json::{Map, Value};
use std::io;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, PoisonError};
use tauri::State;

pub struct NetworkIndex {
    file: Option<PathBuf>,
    /// Place id → what was kept of it. Read from the file when first asked
    places: Mutex<Option<Map<String, Value>>>,
}

impl NetworkIndex {
    /// Without a file, it is held while the app runs only
    pub fn new(file: Option<PathBuf>) -> Self {
        Self { file, places: Mutex::new(None) }
    }

    /// A file which cannot be read holds nothing: the places are read again
    fn places(&self) -> MutexGuard<'_, Option<Map<String, Value>>> {
        let mut places = self.places.lock().unwrap_or_else(PoisonError::into_inner);
        places.get_or_insert_with(|| {
            let bytes = self.file.as_deref().and_then(|file| std::fs::read(file).ok());
            bytes.and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
        });
        places
    }

    pub fn all(&self) -> Map<String, Value> {
        self.places().clone().unwrap_or_default()
    }

    /// `None` drops the place. The file is written only when something changed
    pub fn put(&self, id: String, place: Option<Value>) -> io::Result<()> {
        let mut guard = self.places();
        let Some(places) = guard.as_mut() else { return Ok(()) };
        let changed = match place {
            Some(place) if places.get(&id) == Some(&place) => false,
            Some(place) => {
                places.insert(id, place);
                true
            }
            None => places.remove(&id).is_some(),
        };
        match &self.file {
            // Written under the lock, so that an earlier content never replaces a later one
            Some(file) if changed => app_paths::fs::atomic_write(file, &serde_json::to_vec(places)?),
            _ => Ok(()),
        }
    }
}

#[tauri::command]
pub async fn network_index_load(index: State<'_, NetworkIndex>) -> Result<Map<String, Value>, String> {
    Ok(index.all())
}

#[tauri::command]
pub async fn network_index_put(index: State<'_, NetworkIndex>, id: String, place: Option<Value>) -> Result<(), String> {
    // The error can hold a path with the user name, so only its kind goes back
    index.put(id, place).map_err(|e| e.kind().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn what_was_put_is_there_for_the_next_start() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("cache").join("network-index.json");
        let index = NetworkIndex::new(Some(file.clone()));
        assert!(index.all().is_empty());
        let nas = json!({ "url": "smb://nas/share/", "dirs": ["写真"], "files": [], "partial": false, "until": 1 });
        index.put("nas".into(), Some(nas.clone())).unwrap();
        index.put("web".into(), Some(json!({ "url": "https://example.com/" }))).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        }
        index.put("web".into(), None).unwrap();

        let next = NetworkIndex::new(Some(file));
        assert_eq!(next.all().len(), 1);
        assert_eq!(next.all()["nas"], nas);
    }

    #[test]
    fn a_broken_file_holds_nothing_and_is_replaced() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("network-index.json");
        std::fs::write(&file, "{ broken").unwrap();
        let index = NetworkIndex::new(Some(file.clone()));
        assert!(index.all().is_empty());
        index.put("nas".into(), Some(json!({}))).unwrap();
        assert_eq!(NetworkIndex::new(Some(file)).all().len(), 1);
    }
}
