//! One system file dialog at a time: the Save dialog (`file_store::file_bytes_save`) and an app's files.pick
//! (`linked_files::linked_files_pick`). Both are given the Ghostly window as parent, but on Linux the dialog plugin's
//! GTK 3 backend ignores it: the dialog belongs to no window, the Ghostly window stays usable behind it, and a second
//! Save opened a second dialog beside the first. While one is up the next is not opened.

use std::sync::atomic::{AtomicBool, Ordering};

/// Whether a dialog is up, for the whole app.
pub struct Dialogs(AtomicBool);

pub static DIALOGS: Dialogs = Dialogs(AtomicBool::new(false));

/// A dialog that may be shown: the next one waits for this to go, when the dialog answers (picked, cancelled, failed).
/// Moved into the thread that waits on the dialog, so it goes with the dialog even when the command does not wait.
pub struct Up(&'static AtomicBool);

impl Dialogs {
    /// None while another dialog is up.
    pub fn open(&'static self) -> Option<Up> {
        self.0
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Up(&self.0))
    }
}

impl Drop for Up {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    // covers: files.download
    use super::*;

    fn dialogs() -> &'static Dialogs {
        Box::leak(Box::new(Dialogs(AtomicBool::new(false))))
    }

    /// The issue: with a Save dialog up, a second Save opened a second dialog beside the first.
    #[test]
    fn a_second_dialog_waits_for_the_first_to_answer() {
        let dialogs = dialogs();
        let first = dialogs.open().expect("the first dialog opens");
        assert!(
            dialogs.open().is_none(),
            "a second dialog while the first is up"
        );
        assert!(dialogs.open().is_none(), "nor a third");
        // Cancelled, picked or failed: the dialog's thread lets go, and the next one opens.
        drop(first);
        let again = dialogs.open().expect("a dialog after the first answered");
        assert!(dialogs.open().is_none());
        drop(again);
        assert!(dialogs.open().is_some());
    }

    /// Requests at once, from many threads: one dialog. The thread that waited on it lets it go, even by a panic.
    #[test]
    fn requests_at_once_open_one_dialog() {
        let dialogs = dialogs();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let asking: Vec<_> = (0..8)
            .map(|_| {
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    dialogs.open()
                })
            })
            .collect();
        let ups: Vec<_> = asking.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(ups.iter().filter(|up| up.is_some()).count(), 1);
        let up = ups.into_iter().flatten().next().unwrap();
        assert!(dialogs.open().is_none());
        let failed = std::thread::spawn(move || {
            let _up = up;
            panic!("the dialog failed");
        });
        assert!(failed.join().is_err());
        assert!(dialogs.open().is_some(), "a dialog after one that failed");
    }

    /// Both commands take the one `DIALOGS` (in one test, as it is one for the whole app): with a dialog up, a Save
    /// answers cancelled and an app's pick too fast, before asking the dialog plugin for anything. The mock app has no
    /// dialog plugin, so a command that reached `app.dialog()` panics here.
    #[test]
    fn a_save_or_a_pick_while_a_dialog_is_up_opens_none() {
        use crate::file_store::{file_bytes_save, FileStore};
        use crate::linked_files::{linked_files_pick, LinkedFiles};
        use tauri::test::{mock_builder, mock_context, noop_assets};
        const APP: &str = "ybndrfg8ejkmcpqxot1uwisza345h769ybndrfg8ejkmcpqxot1u/cinema";
        const PICK: &str = "TdXg7wqLsk2Rk0bYp1vZcA";
        let dir = std::env::temp_dir().join(format!("ghostly-file-dialog-{}", std::process::id()));
        let links = LinkedFiles::new(dir.join("linked"));
        let app = mock_builder()
            .manage(FileStore::new(dir.join("files")))
            .manage(links.clone())
            .build(mock_context(noop_assets()))
            .expect("app");
        let up = DIALOGS.open().expect("no dialog up yet");
        let saved = tauri::async_runtime::block_on(file_bytes_save(
            app.handle().clone(),
            "ghostly-a".into(),
            "chat-in-x".into(),
            "report.pdf".into(),
            Some("en".into()),
        ));
        assert_eq!(saved, Ok(false), "a second Save opens no second dialog");
        let picked = tauri::async_runtime::block_on(linked_files_pick(
            app.handle().clone(),
            "ghostly".into(),
            APP.into(),
            PICK.into(),
            "Cinema asks to read a folder".into(),
            true,
            Vec::new(),
        ));
        assert!(
            picked.as_ref().unwrap_err().starts_with("too-fast: "),
            "{picked:?}"
        );
        drop(up);
        // The app's own pick hold went with the refusal: its next pick is not stuck behind a dialog never opened.
        assert!(links.start_pick("ghostly", APP, PICK).is_ok());
        let _ = std::fs::remove_dir_all(dir);
    }
}
