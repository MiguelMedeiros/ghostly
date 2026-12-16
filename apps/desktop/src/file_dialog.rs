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
}
