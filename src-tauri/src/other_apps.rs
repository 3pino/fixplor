//! Files and links opened in other apps. On Linux they are launched here, so that they get the environment Fixplor was
//! started with, without what Fixplor sets for its own WebView. On Windows the opener plugin launches them.

use crate::fs::{FsError, FsResult};
use tauri::AppHandle;

#[cfg(target_os = "linux")]
pub use linux::{launch_context, set_webview_env};

/// Opens a file with its default app
pub fn open_file(app: &AppHandle, path: std::path::PathBuf) -> FsResult<()> {
    // Linux hands the bytes of the name over as they are
    #[cfg(target_os = "linux")]
    let done = {
        let _ = app;
        linux::open_file(&path)
    };
    #[cfg(not(target_os = "linux"))]
    let done = {
        use tauri_plugin_opener::OpenerExt;
        // The plugin takes a string: never hand it a different name
        let text = path.to_str().ok_or_else(|| FsError::new("bad_name", "この名前のファイルは、他のアプリに渡せません"))?;
        app.opener().open_path(text, None::<&str>)
    };
    done.map_err(|e| FsError::new("io", format!("開けませんでした: {e}")))
}

/// Opens a link of the app in the browser or the mail app. Linux only: elsewhere the links go through the opener
/// plugin. The same kinds of address as the plugin allows
#[cfg(target_os = "linux")]
#[tauri::command]
pub async fn open_link(url: String) -> FsResult<()> {
    if !["https://", "http://", "mailto:", "tel:"].iter().any(|scheme| url.starts_with(scheme)) {
        return Err(FsError::new("invalid", "開けないアドレスです"));
    }
    crate::blocking("open_link", move || linux::open(url.as_ref()).map_err(|e| FsError::new("io", format!("開けませんでした: {e}")))).await
}

#[cfg(target_os = "linux")]
mod linux {
    use gtk::gio::{self, prelude::*};
    use std::ffi::OsStr;
    use std::io;
    use std::os::unix::process::CommandExt;
    use std::path::Path;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    /// Keeps WebKitGTK from using its GL video sink (see `set_webview_env`)
    const GL_SINK: &str = "WEBKIT_GST_DISABLE_GL_SINK";
    /// Says that `GL_SINK` was set by Fixplor. An environment variable, so that it is still known after a restart
    const MARK: &str = "FIXPLOR_SET_GL_SINK";
    /// A launcher that has not failed by now has handed the file over (the opener plugin waits as long)
    const LAUNCH_WAIT: Duration = Duration::from_millis(250);

    /// Called first in `run`, before threads and WebView processes. The icon view draws a frame of each video on a
    /// canvas. With WebKitGTK's GL video sink, a frame decoded by the GPU comes out blank or broken there
    pub fn set_webview_env() {
        if std::env::var_os(GL_SINK).is_none() {
            std::env::set_var(GL_SINK, "1");
            std::env::set_var(MARK, "1");
        }
    }

    /// The variables that other apps must not get. None when the user set the value
    fn added() -> &'static [&'static str] {
        if std::env::var_os(MARK).is_some() {
            &[GL_SINK, MARK]
        } else {
            &[]
        }
    }

    /// For the apps started through GIO
    pub fn launch_context() -> gio::AppLaunchContext {
        context_without(added())
    }

    fn context_without(names: &[&str]) -> gio::AppLaunchContext {
        let context = gio::AppLaunchContext::new();
        for name in names {
            context.unsetenv(name);
        }
        context
    }

    /// Opens a file with its default app. A link whose target is gone is an error here, as with the opener plugin: the
    /// launchers would not report it (KDE shows its dialog to choose an app)
    pub fn open_file(path: &Path) -> io::Result<()> {
        std::fs::metadata(path)?;
        open(path.as_ref())
    }

    /// Opens a file or a link with its default app, with the launchers that the opener plugin uses (xdg-open first)
    pub fn open(target: &OsStr) -> io::Result<()> {
        launch(open::commands(target), added(), LAUNCH_WAIT)
    }

    /// Runs the launchers in turn until one does not fail within `wait`, each without the variables in `without`
    fn launch(launchers: Vec<Command>, without: &[&str], wait: Duration) -> io::Result<()> {
        let mut failed = None;
        for mut command in launchers {
            for name in without {
                command.env_remove(name);
            }
            // Its own process group: a signal from the terminal Fixplor runs in does not reach the app
            command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0);
            let mut child = match command.spawn() {
                Ok(child) => child,
                Err(e) => {
                    failed.get_or_insert(e);
                    continue;
                }
            };
            let start = Instant::now();
            loop {
                match child.try_wait()? {
                    Some(status) if status.success() => return Ok(()),
                    Some(status) => {
                        failed = Some(io::Error::other(format!("{:?}: {status}", command.get_program())));
                        break;
                    }
                    None if start.elapsed() < wait => std::thread::sleep(Duration::from_millis(10)),
                    None => {
                        // Still running: it is reaped when it ends
                        std::thread::spawn(move || {
                            let _ = child.wait();
                        });
                        return Ok(());
                    }
                }
            }
        }
        Err(failed.unwrap_or_else(|| io::Error::other("no launcher")))
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        const LONG: Duration = Duration::from_secs(30);

        /// Succeeds only when the launched command has no HOME
        fn without_home() -> Command {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", "test -z \"${HOME+set}\""]);
            command
        }

        #[test]
        fn a_launched_app_does_not_get_the_variables_left_out() {
            launch(vec![without_home()], &["HOME"], LONG).unwrap();
            assert!(launch(vec![without_home()], &[], LONG).is_err());
        }

        #[test]
        fn a_link_whose_target_is_gone_is_not_handed_to_a_launcher() {
            let dir = tempfile::tempdir().unwrap();
            let link = dir.path().join("gone");
            std::os::unix::fs::symlink(dir.path().join("missing"), &link).unwrap();
            assert_eq!(open_file(&link).unwrap_err().kind(), io::ErrorKind::NotFound);
        }

        #[test]
        fn a_launcher_that_fails_passes_on_to_the_next() {
            let run = |programs: &[&str]| launch(programs.iter().map(Command::new).collect(), &[], LONG);
            run(&["/no/such/launcher", "/bin/false", "/bin/true"]).unwrap();
            assert!(run(&["/bin/false"]).is_err());
            assert!(run(&["/no/such/launcher"]).is_err());
        }

        #[test]
        fn an_app_started_through_gio_does_not_get_the_variables_left_out() {
            let has_path = |names: &[&str]| context_without(names).environment().iter().any(|v| v.to_string_lossy().starts_with("PATH="));
            assert!(has_path(&[]));
            assert!(!has_path(&["PATH"]));
        }
    }
}
