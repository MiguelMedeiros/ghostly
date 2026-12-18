//! Files sent and received in chats, as real files in the app's data folder: `files/<space>/<id>`,
//! one folder per profile (`space` is the page's database name). The peer in the WebView writes a
//! file in order, a step at a time, and reads it back in ranges, so no file is ever held whole in
//! memory, on either side of the IPC. Ids and spaces are checked to be plain names, never paths.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use tauri::ipc::{InvokeBody, Request, Response};

/// The most one call moves: the page reads and writes 1 MiB at a time, this leaves room.
pub const MAX_STEP: u64 = 16 * 1024 * 1024;

/// A copy the page stages to save bytes it holds in memory through the save dialog: `save-<uuid>`.
const STAGED_SAVE_PREFIX: &str = "save-";

/// A profile space (the page's database name) is a plain name, never a path.
pub fn check_space(space: &str) -> Result<(), String> {
    if space.is_empty()
        || space.len() > 100
        || space.starts_with('.')
        || !space
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
    {
        return Err("Invalid profile space".into());
    }
    Ok(())
}

/// What an io error says to the page. A full disk or a used-up quota starts with Linux's words, "No space left on
/// device", on every OS, with the system's own after them: the page tells no room by those words (a forward's
/// `forwardError`, a received file's "Could not store the file"), and Windows says it its own way, in its own language.
fn io_text(error: std::io::Error) -> String {
    let text = error.to_string();
    let full = matches!(
        error.kind(),
        std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded
    );
    if full && !text.starts_with("No space left on device") {
        format!("No space left on device: {text}")
    } else {
        text
    }
}

/// What a profile's files take on disk ([`FileStore::usage`]), for Settings' "Storage used".
#[derive(serde::Serialize, Default, Debug, PartialEq, Eq)]
pub struct Usage {
    /// The bytes of the files sent and received.
    pub files: u64,
    /// How many files.
    pub count: u64,
    /// The bytes of the copies staged for a save (a backup, a file being saved).
    pub staged: u64,
}

/// Where the files are: set once the app knows its data folder.
#[derive(Clone)]
pub struct FileStore {
    base: PathBuf,
}

impl FileStore {
    pub fn new(base: PathBuf) -> Self {
        Self { base }
    }

    /// Once at start: a files folder an older version made with the default mode (others may list it, on a
    /// machine whose home folders they may enter) becomes the user's alone. Best effort.
    pub fn keep_private(&self) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if self.base.is_dir() {
                let _ = fs::set_permissions(&self.base, fs::Permissions::from_mode(0o700));
            }
        }
    }

    /// Once at start, before anyone can press Save: copies staged for a save that never finished are removed from every
    /// profile's folder. The page removes its copy once the save command answers (`saveStaged` in
    /// packages/browser/src/platform/services.ts), but a save dialog that never answers (on Linux GTK's can open
    /// out of sight, and waits with no timeout) keeps the command waiting, and closing the app or reloading the page
    /// then leaves the copy behind. Nothing is being saved yet here. The hidden copies `own` makes (`.<id>.own`) that
    /// a kill left before their rename go too: nothing is written yet either. Best effort.
    pub fn remove_staged_saves(&self) {
        let Ok(spaces) = fs::read_dir(&self.base) else {
            return;
        };
        for space in spaces.flatten() {
            let name = space.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if check_space(name).is_ok() && space.path().is_dir() {
                let _ = self.remove_where(name, STAGED_SAVE_PREFIX);
                for entry in fs::read_dir(space.path()).into_iter().flatten().flatten() {
                    let file = entry.file_name();
                    let file = file.to_string_lossy();
                    if file.starts_with('.') && file.ends_with(".own") && entry.path().is_file() {
                        let _ = fs::remove_file(entry.path());
                    }
                }
            }
        }
    }

    fn folder(&self, space: &str) -> Result<PathBuf, String> {
        check_space(space)?;
        Ok(self.base.join(space))
    }

    fn path(&self, space: &str, id: &str) -> Result<PathBuf, String> {
        Ok(self.folder(space)?.join(check_id(id)?))
    }

    /// Where a stored file is, for serving it in ranges (`file_stream.rs`): checked like every other access.
    pub fn path_of(&self, space: &str, id: &str) -> Result<PathBuf, String> {
        self.path(space, id)
    }

    /// Writes `bytes` at `offset`, which must be the file's length: files grow in order only.
    pub fn append(&self, space: &str, id: &str, offset: u64, bytes: &[u8]) -> Result<(), String> {
        if bytes.len() as u64 > MAX_STEP {
            return Err("Too much at once".into());
        }
        let path = self.path(space, id)?;
        private_folder(path.parent().unwrap()).map_err(io_text)?;
        own(&path, None).map_err(io_text)?;
        let mut options = OpenOptions::new();
        options.create(true).truncate(false).write(true);
        // A received file is the chat's plain bytes: the user's alone, whatever the umask.
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&path).map_err(io_text)?;
        let length = file.metadata().map_err(io_text)?.len();
        if length != offset {
            return Err("File write out of order".into());
        }
        file.seek(SeekFrom::Start(offset)).map_err(io_text)?;
        file.write_all(bytes).map_err(io_text)
    }

    /// What was written so far survives a crash. Opened for writing: Windows refuses to flush a read-only handle
    /// (`FlushFileBuffers`, "Access is denied").
    pub fn flush(&self, space: &str, id: &str) -> Result<(), String> {
        match OpenOptions::new().write(true).open(self.path(space, id)?) {
            Ok(file) => file.sync_all().map_err(io_text),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn size(&self, space: &str, id: &str) -> Result<Option<u64>, String> {
        match fs::metadata(self.path(space, id)?) {
            Ok(meta) => Ok(Some(meta.len())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    pub fn truncate(&self, space: &str, id: &str, size: u64) -> Result<(), String> {
        let path = self.path(space, id)?;
        let mut file = match OpenOptions::new().write(true).open(&path) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && size == 0 => return Ok(()),
            Err(e) => return Err(e.to_string()),
        };
        if size < file.metadata().map_err(io_text)?.len() {
            if own(&path, Some(size)).map_err(io_text)? {
                file = OpenOptions::new()
                    .write(true)
                    .open(&path)
                    .map_err(io_text)?;
            }
            file.set_len(size).map_err(io_text)?;
        }
        file.sync_all().map_err(io_text)
    }

    /// At most `length` bytes from `offset`; fewer only at the end of the file.
    pub fn read(&self, space: &str, id: &str, offset: u64, length: u64) -> Result<Vec<u8>, String> {
        let mut file = File::open(self.path(space, id)?).map_err(io_text)?;
        file.seek(SeekFrom::Start(offset)).map_err(io_text)?;
        let mut out = Vec::new();
        file.take(length.min(MAX_STEP))
            .read_to_end(&mut out)
            .map_err(io_text)?;
        Ok(out)
    }

    /// SHA-256 of the stored file, base64url, read in 1 MiB steps.
    pub fn digest(&self, space: &str, id: &str) -> Result<String, String> {
        let mut file = File::open(self.path(space, id)?).map_err(io_text)?;
        Ok(URL_SAFE_NO_PAD.encode(digest_of(&mut file)?))
    }

    /// `from_space`'s file `from_id` under `id` in `space` as well, a second name of the same file (a hard link): nothing
    /// is read or written. A move back to a device whose frozen copy holds a file gives the staged profile its own name
    /// for it; the frozen copy keeps its own, for a revert. `append` and `truncate` give a name a file of its own
    /// (`own`) before they write, so the other name keeps its bytes. Unix only (Linux, macOS, Android): Windows has no
    /// stable way to count a file's names, so the page copies there.
    pub fn link(
        &self,
        from_space: &str,
        from_id: &str,
        space: &str,
        id: &str,
    ) -> Result<(), String> {
        let from = self.path(from_space, from_id)?;
        let to = self.path(space, id)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            // Already that file (a retry, or a name a case-insensitive disk folds to the same one): removing `to` first
            // would remove the only name it has.
            if let (Ok(a), Ok(b)) = (fs::metadata(&from), fs::metadata(&to)) {
                if a.dev() == b.dev() && a.ino() == b.ino() {
                    return Ok(());
                }
            }
            private_folder(to.parent().unwrap()).map_err(io_text)?;
            self.remove(space, id)?;
            fs::hard_link(&from, &to).map_err(io_text)
        }
        #[cfg(not(unix))]
        {
            let _ = (from, to);
            Err("Not supported on this platform".into())
        }
    }

    pub fn remove(&self, space: &str, id: &str) -> Result<(), String> {
        match fs::remove_file(self.path(space, id)?) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }

    /// Every file of the space whose id starts with `prefix` ("" for all of them).
    pub fn remove_where(&self, space: &str, prefix: &str) -> Result<(), String> {
        if !prefix.is_empty() {
            check_id(prefix)?;
        }
        let folder = self.folder(space)?;
        let entries = match fs::read_dir(&folder) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.to_string()),
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name.to_string_lossy().starts_with(prefix) && entry.path().is_file() {
                fs::remove_file(entry.path()).map_err(io_text)?;
            }
        }
        Ok(())
    }

    /// What the space's folder holds: the bytes of its files, and of the copies staged for a save (`save-…`:
    /// a backup being made, or a file on its way through the save dialog), apart. A folder not made yet holds
    /// nothing.
    pub fn usage(&self, space: &str) -> Result<Usage, String> {
        let folder = self.folder(space)?;
        let entries = match fs::read_dir(&folder) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Usage::default()),
            Err(e) => return Err(e.to_string()),
        };
        let mut usage = Usage::default();
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let name = entry.file_name();
            let name = name.to_string_lossy();
            // A hidden name is never a file of the page's (`check_id`): an `own` copy a kill left behind.
            if !meta.is_file() || name.starts_with('.') {
                continue;
            }
            if name.starts_with(STAGED_SAVE_PREFIX) {
                usage.staged += meta.len();
            } else {
                usage.files += meta.len();
                usage.count += 1;
            }
        }
        Ok(usage)
    }

    /// Free bytes on the disk that holds the files.
    pub fn room(&self) -> Result<u64, String> {
        let mut dir = self.base.as_path();
        // The folder may not exist yet: the first one up that does is on the same disk.
        while !dir.exists() {
            dir = dir.parent().ok_or("No data folder")?;
        }
        fs4::available_space(dir).map_err(io_text)
    }

    /// Copies a stored file to `target`, a step at a time, marked as downloaded (`mark_downloaded`). Not on Android,
    /// whose document picker gives no path (the Kotlin side copies there).
    #[cfg_attr(target_os = "android", allow(dead_code))]
    pub fn copy_to(&self, space: &str, id: &str, target: &Path) -> Result<(), String> {
        let mut from = File::open(self.path(space, id)?).map_err(io_text)?;
        write_whole(target, &self.saving(), |to| {
            std::io::copy(&mut from, to).map(|_| ())
        })?;
        mark_downloaded(target);
        Ok(())
    }

    /// Where each save a copy notes its partial copy's path while it writes it (`write_whole`): a name no profile
    /// space takes.
    fn saving(&self) -> PathBuf {
        self.base.join(SAVING)
    }

    /// Partial copies of a save cut short, in the folders the person chose (Downloads, a USB stick), removed: at
    /// start, after a crash or a power loss, and as the app ends (`RunEvent::Exit`: the window closed on Linux or
    /// Windows, Quit, a logout), when a copy still running would never come back to remove its own. Only a path whose
    /// name is a partial copy's (`.<name>.<16 hex>.part`) is removed. Best effort.
    pub fn remove_unfinished_saves(&self) {
        let Ok(notes) = fs::read_dir(self.saving()) else {
            return;
        };
        for note in notes.flatten() {
            if let Ok(partial) = fs::read_to_string(note.path()) {
                let partial = PathBuf::from(partial);
                if partial.file_name().is_some_and(is_partial_name) && partial.is_file() {
                    let _ = fs::remove_file(&partial);
                }
            }
            let _ = fs::remove_file(note.path());
        }
    }
}

/// The folder of the notes of saves being written ([`FileStore::saving`]).
const SAVING: &str = ".saving";

/// Writes `target` whole or not at all. The bytes go to a hidden name in the same folder (so the
/// rename stays on one disk) and take the chosen name only once all of them are on the disk. A copy
/// that fails partway (a full disk, a removed drive) leaves no half file under the name the person
/// chose, and does not truncate a file that was there before. One the app's end cuts short never comes
/// back here: the partial's path is noted in `notes` first, for [`FileStore::remove_unfinished_saves`].
#[cfg_attr(target_os = "android", allow(dead_code))]
fn write_whole(
    target: &Path,
    notes: &Path,
    write: impl FnOnce(&mut File) -> std::io::Result<()>,
) -> Result<(), String> {
    let partial = partial_path(target)?;
    let note = note_partial(notes, &partial);
    let result = (|| {
        let mut to = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&partial)?;
        write(&mut to)?;
        to.sync_all()?;
        drop(to);
        fs::rename(&partial, target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&partial);
    }
    if let Some(note) = note {
        let _ = fs::remove_file(note);
    }
    result.map_err(io_text)
}

/// Notes `partial`'s path in a file of its own in `notes`, on the disk before the copy starts (a power loss keeps
/// it). None when it could not be noted (a path that is not UTF-8): the save goes on all the same.
#[cfg_attr(target_os = "android", allow(dead_code))]
fn note_partial(notes: &Path, partial: &Path) -> Option<PathBuf> {
    let text = partial.to_str()?;
    private_folder(notes).ok()?;
    let note = notes.join(format!("{:016x}", rand::random::<u64>()));
    let written = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&note)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()
    })();
    match written {
        Ok(()) => Some(note),
        Err(_) => {
            let _ = fs::remove_file(&note);
            None
        }
    }
}

/// `.<name>.<16 hex>.part`, a name [`partial_path`] makes.
fn is_partial_name(name: &std::ffi::OsStr) -> bool {
    let Some(name) = name.to_str() else {
        return false;
    };
    let Some(rest) = name.strip_suffix(".part") else {
        return false;
    };
    let Some((start, random)) = rest.rsplit_once('.') else {
        return false;
    };
    start.len() > 1
        && start.starts_with('.')
        && random.len() == 16
        && random.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `.<name>.<random>.part` beside `target`, its name cut to fit [`NAME_BYTES`]: a name the disk takes (up to 255
/// bytes) would not, 23 bytes longer.
#[cfg_attr(target_os = "android", allow(dead_code))]
fn partial_path(target: &Path) -> Result<PathBuf, String> {
    let name = target
        .file_name()
        .ok_or_else(|| "The chosen place has no file name".to_string())?
        .to_string_lossy();
    let suffix = format!(".{:016x}.part", rand::random::<u64>());
    let room = NAME_BYTES - 1 - suffix.len();
    let mut used = 0;
    let name: String = name
        .chars()
        .take_while(|c| {
            used += c.len_utf8();
            used <= room
        })
        .collect();
    Ok(target.with_file_name(format!(".{name}{suffix}")))
}

/// The system's "downloaded from the internet" mark on a saved copy: a contact sent it, so opening
/// or running it goes through Gatekeeper (macOS) or SmartScreen and Office's Protected View
/// (Windows) first, as it would from a browser. Best effort: a disk that cannot hold the mark (FAT,
/// some network shares) still gets the copy.
#[cfg_attr(target_os = "android", allow(dead_code))]
fn mark_downloaded(target: &Path) {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(path) = std::ffi::CString::new(target.as_os_str().as_bytes()) else {
            return;
        };
        let seconds = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        // Flags 0x0001 (downloaded) and 0x0080, as browsers write them; then time and agent.
        let value = format!("0081;{seconds:08x};Ghostly;");
        // SAFETY: both names are NUL-terminated; the value is passed with its length.
        unsafe {
            libc::setxattr(
                path.as_ptr(),
                c"com.apple.quarantine".as_ptr(),
                value.as_ptr().cast(),
                value.len(),
                0,
                0,
            );
        }
    }
    #[cfg(windows)]
    {
        // The Mark of the Web: an NTFS stream next to the file's data, zone 3 (internet).
        let mut stream = target.as_os_str().to_owned();
        stream.push(":Zone.Identifier");
        let _ = fs::write(PathBuf::from(stream), "[ZoneTransfer]\r\nZoneId=3\r\n");
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = target;
}

/// The folder and any missing above it, made the user's alone (0700) on Unix.
fn private_folder(path: &Path) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

/// A file with another name too (`FileStore::link`) gets one of its own before it is written: its bytes (the first
/// `keep` of them, when given) are copied to a hidden name beside it, which then takes its name. The other name keeps
/// the file it had. Resolves to whether it was copied. A file with one name, or none, is left as it is.
fn own(path: &Path, keep: Option<u64>) -> std::io::Result<bool> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match fs::metadata(path) {
            Ok(meta) if meta.nlink() > 1 => {}
            Ok(_) => return Ok(false),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e),
        }
        // A file id is never a hidden name (`check_id`), so no file of the page's is under this one.
        let copy = path.with_file_name(format!(
            ".{}.own",
            path.file_name().unwrap_or_default().to_string_lossy()
        ));
        let result = (|| {
            let mut options = OpenOptions::new();
            options.create(true).truncate(true).write(true);
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            let mut to = options.open(&copy)?;
            let from = File::open(path)?;
            std::io::copy(&mut from.take(keep.unwrap_or(u64::MAX)), &mut to)?;
            to.sync_all()?;
            fs::rename(&copy, path)
        })();
        if result.is_err() {
            let _ = fs::remove_file(&copy);
        }
        result.map(|()| true)
    }
    #[cfg(not(unix))]
    {
        let _ = (path, keep);
        Ok(false)
    }
}

fn check_id(id: &str) -> Result<&str, String> {
    if id.is_empty()
        || id.len() > 200
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
    {
        return Err("Invalid file id".into());
    }
    Ok(id)
}

fn digest_of(reader: &mut impl Read) -> Result<[u8; 32], String> {
    let mut hash = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let read = reader.read(&mut buffer).map_err(io_text)?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
    }
    Ok(hash.finalize().into())
}

/// Characters that hide or reorder text: "invoice\u{202E}fdp.exe" reads as "invoiceexe.pdf".
fn invisible(c: char) -> bool {
    matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{206F}' | '\u{2028}' | '\u{2029}' | '\u{FEFF}')
}

/// The longest name the save dialog is given, in characters (as packages/core `sanitizeFileName`).
const MAX_NAME_CHARS: usize = 200;

/// Bytes a file system takes in one name: 255 on ext4, btrfs, APFS (NTFS counts 255 UTF-16 units, within this too).
/// 200 characters of Chinese are 600.
const NAME_BYTES: usize = 255;

/// A suggested name for the save dialog: what the chat shows, without anything that reads as a path.
/// A longer one (in characters, or in bytes) loses the end of its stem, not its extension (up to 15 characters after
/// the last dot).
fn suggested_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .filter(|c| !c.is_control() && !invisible(*c) && !matches!(c, '/' | '\\' | ':'))
        .collect();
    let clean = clean.trim().trim_start_matches('.');
    if clean.is_empty() {
        return "file".into();
    }
    let chars: Vec<char> = clean.chars().collect();
    if chars.len() <= MAX_NAME_CHARS && clean.len() <= NAME_BYTES {
        return clean.to_string();
    }
    let extension: Vec<char> = match chars.iter().rposition(|c| *c == '.') {
        Some(dot)
            if (2..=16).contains(&(chars.len() - dot))
                && !chars[dot + 1..].iter().any(|c| c.is_whitespace()) =>
        {
            chars[dot..].to_vec()
        }
        _ => Vec::new(),
    };
    let room = NAME_BYTES - extension.iter().map(|c| c.len_utf8()).sum::<usize>();
    let mut used = 0;
    let stem: String = chars[..chars.len() - extension.len()]
        .iter()
        .take(MAX_NAME_CHARS - extension.len())
        .take_while(|c| {
            used += c.len_utf8();
            used <= room
        })
        .collect();
    stem.trim_end().chars().chain(extension).collect()
}

/// The save dialog's title on Linux, in the language the page names ("pt", "zh-CN"): the app's own Save (the page's
/// `common.save`). GTK words the dialog's buttons in the system's language but titles it "Save File" in English when
/// the app gives none; Windows and macOS title their own. A language the app does not have reads as English.
#[cfg(any(target_os = "linux", test))]
fn save_title(lang: &str) -> &'static str {
    match lang
        .split(['-', '_'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "pt" => "Salvar",
        "es" => "Guardar",
        "fr" => "Enregistrer",
        "it" => "Salva",
        "zh" | "ja" => "保存",
        "ar" => "حفظ",
        _ => "Save",
    }
}

/// The folder the file storage keeps its spaces in, for a reader elsewhere in Rust (an app window's `file`).
pub fn base_of<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    Ok(store(app)?.base.clone())
}

fn store<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<tauri::State<'_, FileStore>, String> {
    use tauri::Manager;
    app.try_state::<FileStore>()
        .ok_or_else(|| "File storage unavailable".into())
}

fn header<'a>(request: &'a Request<'_>, name: &str) -> Result<&'a str, String> {
    request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| format!("Missing {name}"))
}

/// Android's append: its WebView cannot read a request's body, so Tauri's IPC goes through `postMessage` there, as JSON
/// only. The page sends `{ space, id, offset, bytes }`, the bytes as base64url (a JSON array of numbers would cost the
/// page ~90 ms and Rust 32 MiB of values per MiB).
#[cfg(any(mobile, test))]
fn json_append(args: &serde_json::Value) -> Result<(String, String, u64, Vec<u8>), String> {
    let text = |name: &str| {
        args.get(name)
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .ok_or_else(|| format!("Missing {name}"))
    };
    let offset = args
        .get("offset")
        .and_then(|v| v.as_u64())
        .ok_or("Invalid offset")?;
    let bytes = URL_SAFE_NO_PAD
        .decode(text("bytes")?)
        .map_err(|_| "Expected raw bytes")?;
    Ok((text("space")?, text("id")?, offset, bytes))
}

/// The raw body is the bytes; `x-space`, `x-id` and `x-offset` say where they go. On Android, JSON (`json_append`).
#[tauri::command]
pub async fn file_bytes_append<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request: Request<'_>,
) -> Result<(), String> {
    let (space, id, offset, bytes) = match request.body() {
        InvokeBody::Raw(bytes) => (
            header(&request, "x-space")?.to_string(),
            header(&request, "x-id")?.to_string(),
            header(&request, "x-offset")?
                .parse()
                .map_err(|_| "Invalid offset")?,
            bytes.clone(),
        ),
        #[cfg(mobile)]
        InvokeBody::Json(args) => json_append(args)?,
        #[allow(unreachable_patterns)]
        _ => return Err("Expected raw bytes".into()),
    };
    let store = store(&app)?;
    let base = store.base.clone();
    tauri::async_runtime::spawn_blocking(move || {
        FileStore::new(base).append(&space, &id, offset, &bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn file_bytes_flush<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    space: String,
    id: String,
) -> Result<(), String> {
    let base = store(&app)?.base.clone();
    tauri::async_runtime::spawn_blocking(move || FileStore::new(base).flush(&space, &id))
        .await
        .map_err(|e| e.to_string())?
}

/// Nothing stays open between calls, so closing is making it durable.
#[tauri::command]
pub async fn file_bytes_close<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    space: String,
    id: String,
) -> Result<(), String> {
    file_bytes_flush(app, space, id).await
}

#[tauri::command(async)]
pub fn file_bytes_size<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    space: String,
    id: String,
) -> Result<Option<u64>, String> {
    store(&app)?.size(&space, &id)
}

#[tauri::command]
pub async fn file_bytes_truncate<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    space: String,
    id: String,
    size: u64,
) -> Result<(), String> {
    let base = store(&app)?.base.clone();
    tauri::async_runtime::spawn_blocking(move || FileStore::new(base).truncate(&space, &id, size))
        .await
        .map_err(|e| e.to_string())?
}

/// Raw bytes back, not JSON: a 1 MiB read stays 1 MiB on the way.
#[tauri::command]
pub async fn file_bytes_read<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    space: String,
    id: String,
    offset: u64,
    length: u64,
) -> Result<Response, String> {
    let base = store(&app)?.base.clone();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        FileStore::new(base).read(&space, &id, offset, length)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn file_bytes_digest<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    space: String,
    id: String,
) -> Result<String, String> {
    let base = store(&app)?.base.clone();
    tauri::async_runtime::spawn_blocking(move || FileStore::new(base).digest(&space, &id))
        .await
        .map_err(|e| e.to_string())?
}

/// `fromSpace`'s file `fromId` under `id` in `space` as well, nothing copied ([`FileStore::link`]).
#[tauri::command]
pub async fn file_bytes_link<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    from_space: String,
    from_id: String,
    space: String,
    id: String,
) -> Result<(), String> {
    let base = store(&app)?.base.clone();
    tauri::async_runtime::spawn_blocking(move || {
        FileStore::new(base).link(&from_space, &from_id, &space, &id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn file_bytes_remove<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    space: String,
    id: String,
) -> Result<(), String> {
    let base = store(&app)?.base.clone();
    tauri::async_runtime::spawn_blocking(move || FileStore::new(base).remove(&space, &id))
        .await
        .map_err(|e| e.to_string())?
}

/// A whole chat or profile can be thousands of files: unlinked off the window's thread.
#[tauri::command]
pub async fn file_bytes_remove_where<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    space: String,
    prefix: String,
) -> Result<(), String> {
    use tauri::Manager;
    let base = store(&app)?.base.clone();
    let whole_space = prefix.is_empty();
    let folder = space.clone();
    tauri::async_runtime::spawn_blocking(move || {
        FileStore::new(base).remove_where(&folder, &prefix)
    })
    .await
    .map_err(|e| e.to_string())??;
    // A profile's files all gone: so are the tokens that played them.
    if whole_space {
        if let Some(grants) = app.try_state::<crate::file_stream::StreamGrants>() {
            grants.close_space(&space);
        }
        // And the links to files and folders its apps were given.
        crate::linked_files::drop_space(&app, &space);
    }
    Ok(())
}

/// What the profile's files take on disk: `{ files, count, staged }` in bytes ([`FileStore::usage`]).
#[tauri::command]
pub async fn file_bytes_usage<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    space: String,
) -> Result<Usage, String> {
    let store = store(&app)?.inner().clone();
    tauri::async_runtime::spawn_blocking(move || store.usage(&space))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command(async)]
pub fn file_bytes_room<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    space: String,
) -> Result<u64, String> {
    let store = store(&app)?;
    store.folder(&space)?;
    store.room()
}

/// Where Linux's save dialog starts: Downloads, else home, whichever is a folder now. GTK given none starts in the
/// app's working folder (the AppImage's own folder, a build's sources); Windows and macOS pick their own.
#[cfg(target_os = "linux")]
fn save_folder(downloads: Option<PathBuf>, home: Option<PathBuf>) -> Option<PathBuf> {
    [downloads, home]
        .into_iter()
        .flatten()
        .find(|dir| dir.is_dir())
}

/// Asks where to save a copy (the system's save dialog), then copies the file there. False when
/// the person cancelled, and while another Save or an app's pick dialog is up (`file_dialog`): that one opens no
/// second dialog. `lang`: the language the page is shown in, for the dialog's title on Linux (`save_title`).
#[tauri::command]
pub async fn file_bytes_save<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    space: String,
    id: String,
    name: String,
    lang: Option<String>,
) -> Result<bool, String> {
    let base = store(&app)?.base.clone();
    let files = FileStore::new(base);
    let source = files.path(&space, &id)?;
    // Android: its document picker (Downloads, a cloud drive) answers with a content address, not a path, and the
    // Kotlin side copies the file there (android.rs).
    #[cfg(target_os = "android")]
    {
        let _ = lang;
        crate::android::save_file(source, &suggested_name(&name)).await
    }
    #[cfg(not(target_os = "android"))]
    {
        use tauri::Manager;
        use tauri_plugin_dialog::DialogExt;
        let _ = source;
        let Some(up) = crate::file_dialog::DIALOGS.open() else {
            return Ok(false);
        };
        let dialog = app.dialog().file().set_file_name(suggested_name(&name));
        // Attached to the Ghostly window on Windows and macOS; Linux's GTK 3 dialog takes no parent.
        let dialog = match app.get_webview_window("main") {
            Some(main) => dialog.set_parent(&main),
            None => dialog,
        };
        #[cfg(target_os = "linux")]
        let dialog = {
            let paths = app.path();
            match save_folder(paths.download_dir().ok(), paths.home_dir().ok()) {
                Some(folder) => dialog.set_directory(folder),
                None => dialog,
            }
        };
        #[cfg(target_os = "linux")]
        let dialog = dialog.set_title(save_title(lang.as_deref().unwrap_or_default()));
        #[cfg(not(target_os = "linux"))]
        let _ = lang;
        let target = tauri::async_runtime::spawn_blocking(move || {
            let _up = up;
            dialog.blocking_save_file()
        })
        .await
        .map_err(|e| e.to_string())?;
        let Some(target) = target else {
            return Ok(false);
        };
        let target = target.into_path().map_err(|e| e.to_string())?;
        tauri::async_runtime::spawn_blocking(move || files.copy_to(&space, &id, &target))
            .await
            .map_err(|e| e.to_string())??;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    // covers: files.storage, files.download
    use super::*;

    /// The issue: Windows says a full disk in its own words ("There is not enough space on the disk. (os error
    /// 112)", in the system's language), which the page's rules for a full disk never matched, so a forward showed
    /// them raw and a received file said to ask for it again instead of to free some space.
    #[test]
    fn a_full_disk_says_so_in_the_words_the_page_knows_on_every_os() {
        use std::io::{Error, ErrorKind};
        let windows = Error::new(
            ErrorKind::StorageFull,
            "There is not enough space on the disk. (os error 112)",
        );
        assert_eq!(
            io_text(windows),
            "No space left on device: There is not enough space on the disk. (os error 112)"
        );
        // Linux's own words stay as they are; a quota used up reads as no room too.
        #[cfg(target_os = "linux")]
        {
            assert_eq!(
                io_text(Error::from_raw_os_error(28)),
                "No space left on device (os error 28)"
            );
            assert_eq!(
                io_text(Error::from_raw_os_error(122)),
                "No space left on device: Disk quota exceeded (os error 122)"
            );
        }
        // Anything else as before.
        assert_eq!(
            io_text(Error::new(
                ErrorKind::PermissionDenied,
                "Access is denied. (os error 5)"
            )),
            "Access is denied. (os error 5)"
        );
    }

    /// The issue: GTK titled the save dialog "Save File" in English, whatever language the app was in.
    #[test]
    fn the_linux_save_dialog_is_titled_in_the_app_language() {
        for (lang, title) in [
            ("en", "Save"),
            ("pt", "Salvar"),
            ("pt-BR", "Salvar"),
            ("es", "Guardar"),
            ("fr", "Enregistrer"),
            ("it", "Salva"),
            ("zh", "保存"),
            ("ja", "保存"),
            ("ar", "حفظ"),
            ("AR", "حفظ"),
            ("de", "Save"),
            ("", "Save"),
        ] {
            assert_eq!(save_title(lang), title, "{lang:?}");
        }
    }

    /// The issue: Linux's save dialog opened in the app's working folder (a build's sources, the AppImage's own
    /// folder), not in Downloads. Downloads gone or never set up: home; neither: GTK's own choice.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_linux_save_dialog_starts_in_downloads_else_home() {
        let (_, base) = store();
        let downloads = base.join("Downloads");
        fs::create_dir_all(&downloads).unwrap();
        let home = base.clone();
        let gone = base.join("Gone");
        assert_eq!(
            save_folder(Some(downloads.clone()), Some(home.clone())),
            Some(downloads)
        );
        assert_eq!(
            save_folder(Some(gone.clone()), Some(home.clone())),
            Some(home.clone())
        );
        assert_eq!(save_folder(None, Some(home.clone())), Some(home));
        assert_eq!(save_folder(Some(gone.clone()), Some(gone)), None);
        assert_eq!(save_folder(None, None), None);
        let _ = fs::remove_dir_all(&base);
    }

    fn store() -> (FileStore, PathBuf) {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "ghostly-files-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        (FileStore::new(dir.clone()), dir)
    }

    /// Deterministic bytes, made a step at a time: the test never holds the whole file.
    fn step(index: u64, len: usize) -> Vec<u8> {
        (0..len)
            .map(|i| ((index * 7919 + i as u64 * 31) % 251) as u8)
            .collect()
    }

    #[test]
    fn an_android_append_carries_its_bytes_as_base64url_in_the_json_args() {
        let bytes = step(3, 1024 * 1024 + 1);
        let args = serde_json::json!({ "space": "ghostly", "id": "chat-in-abc", "offset": 5u64 << 40, "bytes": URL_SAFE_NO_PAD.encode(&bytes) });
        assert_eq!(
            json_append(&args).unwrap(),
            ("ghostly".into(), "chat-in-abc".into(), 5u64 << 40, bytes)
        );
        let broken = serde_json::json!({ "space": "ghostly", "id": "x", "offset": 0, "bytes": "not base64!" });
        assert_eq!(json_append(&broken).unwrap_err(), "Expected raw bytes");
        let numbers =
            serde_json::json!({ "space": "ghostly", "id": "x", "offset": 0, "bytes": [1, 2] });
        assert_eq!(json_append(&numbers).unwrap_err(), "Missing bytes");
        let no_offset = serde_json::json!({ "space": "ghostly", "id": "x", "bytes": "" });
        assert_eq!(json_append(&no_offset).unwrap_err(), "Invalid offset");
    }

    #[test]
    fn a_file_written_in_steps_reads_back_in_ranges_and_hashes_like_its_stream() {
        let (files, dir) = store();
        let steps = 48u64;
        let size = 1024 * 1024;
        let mut hash = Sha256::new();
        for index in 0..steps {
            let bytes = step(index, size);
            hash.update(&bytes);
            files
                .append("ghostly", "chat-in-abc", index * size as u64, &bytes)
                .unwrap();
        }
        files.flush("ghostly", "chat-in-abc").unwrap();
        assert_eq!(
            files.size("ghostly", "chat-in-abc").unwrap(),
            Some(steps * size as u64)
        );
        assert_eq!(
            files.digest("ghostly", "chat-in-abc").unwrap(),
            URL_SAFE_NO_PAD.encode(hash.finalize())
        );
        let middle = files
            .read("ghostly", "chat-in-abc", 5 * size as u64 + 10, 100)
            .unwrap();
        assert_eq!(middle, step(5, size)[10..110].to_vec());
        let end = files
            .read("ghostly", "chat-in-abc", steps * size as u64 - 3, 100)
            .unwrap();
        assert_eq!(end.len(), 3);
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn usage_counts_a_profiles_files_and_its_staged_copies_apart() {
        // covers: settings.storage-used
        let (files, dir) = store();
        assert_eq!(files.usage("p").unwrap(), Usage::default(), "no folder yet");
        files.append("p", "chat-in-a", 0, &[1; 1000]).unwrap();
        files.append("p", "chat-out-b", 0, &[2; 24]).unwrap();
        files.append("p", "save-backup-1", 0, &[3; 500]).unwrap();
        files.append("p", "save-2", 0, &[4; 12]).unwrap();
        files.append("other", "chat-in-c", 0, &[5; 7000]).unwrap();
        assert_eq!(
            files.usage("p").unwrap(),
            Usage {
                files: 1024,
                count: 2,
                staged: 512
            }
        );
        assert!(files.usage("../p").is_err(), "a space is never a path");
        // A hidden copy a kill left behind in `own` is not one of the profile's files, and goes at start.
        fs::write(dir.join("p").join(".chat-in-a.own"), [6; 4000]).unwrap();
        assert_eq!(files.usage("p").unwrap().files, 1024);
        assert_eq!(files.usage("p").unwrap().count, 2);
        files.remove_staged_saves();
        assert!(!dir.join("p").join(".chat-in-a.own").exists());
        assert_eq!(files.size("p", "chat-in-a").unwrap(), Some(1000));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn writes_go_in_order_and_truncate_goes_back_to_a_point() {
        let (files, dir) = store();
        files.append("p", "f1", 0, b"hello").unwrap();
        assert!(files.append("p", "f1", 3, b"x").is_err(), "an overlap");
        assert!(files.append("p", "f1", 9, b"x").is_err(), "a gap");
        files.append("p", "f1", 5, b" world").unwrap();
        files.truncate("p", "f1", 5).unwrap();
        assert_eq!(files.size("p", "f1").unwrap(), Some(5));
        files.append("p", "f1", 5, b"!").unwrap();
        assert_eq!(files.read("p", "f1", 0, 100).unwrap(), b"hello!");
        files.truncate("p", "missing", 0).unwrap();
        assert!(files.truncate("p", "missing", 1).is_err());
        fs::remove_dir_all(dir).ok();
    }

    /// A move back to a device whose frozen copy holds a file over 16 MiB: the staged profile gets a second name of it,
    /// nothing copied, and a write to either name leaves the other's bytes as they were.
    #[cfg(unix)]
    #[test]
    fn a_linked_file_is_one_file_until_either_name_is_written() {
        // covers: devices.handoff
        use std::os::unix::fs::MetadataExt;
        let (files, dir) = store();
        files
            .append("ghostly", "chat-in-v", 0, b"video bytes")
            .unwrap();
        files
            .link("ghostly", "chat-in-v", "ghostly_staged", "chat-in-v")
            .unwrap();
        let ino = |space: &str| {
            fs::metadata(dir.join(space).join("chat-in-v"))
                .unwrap()
                .ino()
        };
        assert_eq!(ino("ghostly"), ino("ghostly_staged"), "one file, two names");
        assert_eq!(
            files.read("ghostly_staged", "chat-in-v", 0, 100).unwrap(),
            b"video bytes"
        );
        // The frozen copy goes once the move is over: the staged name keeps the file.
        files.remove_where("ghostly", "").unwrap();
        assert_eq!(
            files.read("ghostly_staged", "chat-in-v", 0, 100).unwrap(),
            b"video bytes"
        );

        // Linked again, then cut back and written under one name: the other keeps its bytes.
        files
            .link("ghostly_staged", "chat-in-v", "ghostly", "chat-in-v")
            .unwrap();
        files.truncate("ghostly_staged", "chat-in-v", 5).unwrap();
        files
            .append("ghostly_staged", "chat-in-v", 5, b"!")
            .unwrap();
        assert_eq!(
            files.read("ghostly_staged", "chat-in-v", 0, 100).unwrap(),
            b"video!"
        );
        assert_eq!(
            files.read("ghostly", "chat-in-v", 0, 100).unwrap(),
            b"video bytes"
        );
        assert_ne!(ino("ghostly"), ino("ghostly_staged"));
        files
            .link("ghostly", "chat-in-v", "ghostly_staged", "chat-in-w")
            .unwrap();
        files
            .append("ghostly_staged", "chat-in-w", 11, b" more")
            .unwrap();
        assert_eq!(
            files.read("ghostly", "chat-in-v", 0, 100).unwrap(),
            b"video bytes"
        );
        assert_eq!(
            files.read("ghostly_staged", "chat-in-w", 0, 100).unwrap(),
            b"video bytes more"
        );
        // A link onto the same file (a retry, or a name the disk folds to the same one) leaves it where it is.
        files
            .link("ghostly", "chat-in-v", "ghostly", "chat-in-v")
            .unwrap();
        assert_eq!(
            files.read("ghostly", "chat-in-v", 0, 100).unwrap(),
            b"video bytes"
        );
        files
            .link("ghostly", "chat-in-v", "ghostly_staged", "chat-in-w")
            .unwrap();
        files
            .link("ghostly", "chat-in-v", "ghostly_staged", "chat-in-w")
            .unwrap();
        assert_eq!(
            files.read("ghostly_staged", "chat-in-w", 0, 100).unwrap(),
            b"video bytes"
        );
        // No hidden copy is left beside them, and a name is never a path.
        assert_eq!(fs::read_dir(dir.join("ghostly_staged")).unwrap().count(), 2);
        assert!(files
            .link("ghostly", "../x", "ghostly_staged", "y")
            .is_err());
        assert!(files.link("ghostly", "chat-in-v", "..", "y").is_err());
        assert!(files
            .link("ghostly", "missing", "ghostly_staged", "y")
            .is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn stored_files_and_their_folders_are_the_users_alone() {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let (files, dir) = store();
        files.append("space", "chat-in-x", 0, b"bytes").unwrap();
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&dir.join("space")), 0o700);
        assert_eq!(mode(&dir.join("space").join("chat-in-x")), 0o600);
        // A folder an older version left open to others is closed at start.
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        files.keep_private();
        assert_eq!(mode(&dir), 0o700);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn ids_and_spaces_are_names_never_paths() {
        let (files, dir) = store();
        for id in ["../x", "a/b", "", "a.b", "..", &"x".repeat(201)] {
            assert!(files.append("p", id, 0, b"x").is_err(), "{id}");
        }
        for space in ["..", ".hidden", "a/b", ""] {
            assert!(files.append(space, "f", 0, b"x").is_err(), "{space}");
        }
        assert!(files.remove_where("p", "../").is_err());
        assert!(!dir.join("x").exists());
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn removing_by_prefix_keeps_other_chats_and_spaces() {
        let (files, dir) = store();
        for (space, id) in [
            ("p", "chatA-in-1"),
            ("p", "chatA-out-2"),
            ("p", "chatB-in-3"),
            ("q", "chatA-in-4"),
        ] {
            files.append(space, id, 0, b"x").unwrap();
        }
        files.remove_where("p", "chatA-").unwrap();
        assert_eq!(files.size("p", "chatA-in-1").unwrap(), None);
        assert_eq!(files.size("p", "chatA-out-2").unwrap(), None);
        assert_eq!(files.size("p", "chatB-in-3").unwrap(), Some(1));
        assert_eq!(files.size("q", "chatA-in-4").unwrap(), Some(1));
        files.remove_where("p", "").unwrap();
        assert_eq!(files.size("p", "chatB-in-3").unwrap(), None);
        files.remove("q", "chatA-in-4").unwrap();
        files.remove("q", "chatA-in-4").unwrap();
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn room_is_the_free_space_of_the_disk_even_before_the_folder_exists() {
        let (files, _dir) = store();
        assert!(files.room().unwrap() > 0);
    }

    #[test]
    fn copies_staged_for_a_save_that_never_finished_are_gone_at_start() {
        let (files, dir) = store();
        // Left by a save whose dialog never answered before the app closed, in two profiles.
        files
            .append("ghostly", "save-1b4e28ba", 0, b"voice")
            .unwrap();
        files
            .append("ghostly", "save-6ba7b810", 0, b"photo")
            .unwrap();
        files
            .append("ghostly_p2", "save-0f0e0d0c", 0, b"mp3")
            .unwrap();
        // The chats' own files stay, even one whose name only starts alike.
        files.append("ghostly", "chat-in-abc", 0, b"kept").unwrap();
        files.append("ghostly", "saved-note", 0, b"kept").unwrap();
        files
            .append("ghostly_p2", "chat-out-xyz", 0, b"kept")
            .unwrap();
        // Not a profile's folder: left alone.
        fs::write(dir.join("save-stray"), b"not a space").unwrap();
        fs::create_dir_all(dir.join(".hidden")).unwrap();
        fs::write(dir.join(".hidden").join("save-x"), b"not a space").unwrap();

        files.remove_staged_saves();

        assert_eq!(files.size("ghostly", "save-1b4e28ba").unwrap(), None);
        assert_eq!(files.size("ghostly", "save-6ba7b810").unwrap(), None);
        assert_eq!(files.size("ghostly_p2", "save-0f0e0d0c").unwrap(), None);
        assert_eq!(files.size("ghostly", "chat-in-abc").unwrap(), Some(4));
        assert_eq!(files.size("ghostly", "saved-note").unwrap(), Some(4));
        assert_eq!(files.size("ghostly_p2", "chat-out-xyz").unwrap(), Some(4));
        assert!(dir.join("save-stray").is_file());
        assert!(dir.join(".hidden").join("save-x").is_file());
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn with_no_files_folder_yet_there_is_nothing_to_remove() {
        let (files, dir) = store();
        files.remove_staged_saves();
        assert!(!dir.exists());
    }

    #[test]
    fn a_saved_copy_is_the_same_bytes_under_a_clean_name() {
        let (files, dir) = store();
        files.append("p", "f", 0, &step(1, 300_000)).unwrap();
        let target = dir.join("copy.bin");
        files.copy_to("p", "f", &target).unwrap();
        assert_eq!(fs::read(&target).unwrap(), step(1, 300_000));
        assert_eq!(suggested_name("../../etc/passwd"), "etcpasswd");
        assert_eq!(suggested_name(" .bashrc"), "bashrc");
        assert_eq!(suggested_name("invoice\u{202e}fdp.exe"), "invoicefdp.exe");
        assert_eq!(suggested_name(""), "file");
        // A long name is shortened before its extension, so it keeps its type.
        let long = format!("{}.pdf", "r".repeat(230));
        assert_eq!(suggested_name(&long), format!("{}.pdf", "r".repeat(196)));
        assert_eq!(
            suggested_name(&format!("{}    b.txt", "a".repeat(195))),
            format!("{}.txt", "a".repeat(195))
        );
        assert_eq!(
            suggested_name(&format!("{}.{}", "a".repeat(195), "b".repeat(40)))
                .chars()
                .count(),
            200
        );
        assert_eq!(suggested_name(&"x".repeat(500)).chars().count(), 200);
        // A downloaded voice message's name (made by the app) goes through as it is.
        assert_eq!(
            suggested_name("Ghostly voice 2026-09-27 14.01.30.webm"),
            "Ghostly voice 2026-09-27 14.01.30.webm"
        );
        fs::remove_dir_all(dir).ok();
    }

    /// A saved copy came from a contact: it carries the system's "downloaded from the internet"
    /// mark, so opening it goes through Gatekeeper (macOS) or SmartScreen (Windows) first.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_saved_copy_is_quarantined() {
        use std::os::unix::ffi::OsStrExt;
        let (files, dir) = store();
        files.append("p", "f", 0, b"#!/bin/sh\necho boo\n").unwrap();
        let target = dir.join("run me.command");
        files.copy_to("p", "f", &target).unwrap();

        let path = std::ffi::CString::new(target.as_os_str().as_bytes()).unwrap();
        let mut value = [0u8; 256];
        // SAFETY: both strings are NUL-terminated and the buffer is as long as the size given.
        let read = unsafe {
            libc::getxattr(
                path.as_ptr(),
                c"com.apple.quarantine".as_ptr(),
                value.as_mut_ptr().cast(),
                value.len(),
                0,
                0,
            )
        };
        assert!(read > 0, "no quarantine attribute on the saved copy");
        let value = std::str::from_utf8(&value[..read as usize]).unwrap();
        let fields: Vec<&str> = value.split(';').collect();
        assert_eq!(fields[0], "0081", "{value}");
        assert!(u64::from_str_radix(fields[1], 16).unwrap() > 0, "{value}");
        assert_eq!(fields[2], "Ghostly", "{value}");
        fs::remove_dir_all(dir).ok();
    }

    /// The names in a folder, sorted.
    fn names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_saved_copy_takes_its_name_whole_and_leaves_nothing_else() {
        let (files, dir) = store();
        files.append("p", "f", 0, &step(1, 300_000)).unwrap();
        let out = dir.join("out");
        fs::create_dir_all(&out).unwrap();
        let target = out.join("photo.jpg");
        files.copy_to("p", "f", &target).unwrap();
        assert_eq!(fs::read(&target).unwrap(), step(1, 300_000));
        assert_eq!(names(&out), vec!["photo.jpg"]);
        // Saved again over it (the dialog asked): replaced.
        files.append("p", "g", 0, b"new").unwrap();
        files.copy_to("p", "g", &target).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        assert_eq!(names(&out), vec!["photo.jpg"]);
        fs::remove_dir_all(dir).ok();
    }

    /// The issue: a save cut short by the app ending (the window closed on Linux or Windows, a logout, a crash) never
    /// came back to remove its hidden partial copy, and nothing else knew the folder: it stayed in the person's
    /// Downloads for good, as big as what was copied so far.
    #[test]
    fn a_save_cut_short_by_the_app_ending_leaves_nothing_in_the_chosen_folder() {
        let (files, dir) = store();
        files.append("p", "f", 0, b"kept").unwrap();
        let out = dir.join("Downloads");
        fs::create_dir_all(&out).unwrap();
        // A crash (or power loss) mid-copy: write_whole never returns, the partial stays.
        let crashed = std::panic::catch_unwind(|| {
            write_whole(&out.join("video.mp4"), &files.saving(), |to| {
                to.write_all(b"half of it")?;
                panic!("the app ends");
            })
        });
        assert!(crashed.is_err());
        assert_eq!(names(&out).len(), 1, "{:?}", names(&out));
        // The next start removes it.
        files.remove_unfinished_saves();
        assert!(names(&out).is_empty(), "{:?}", names(&out));

        // The app ending while a copy runs (`RunEvent::Exit`, the copy on another thread): its partial goes with it,
        // and the copy, should it get that far, does not take the chosen name.
        let ended = write_whole(&out.join("song.mp3"), &files.saving(), |to| {
            to.write_all(b"half of it")?;
            files.remove_unfinished_saves();
            to.write_all(b" and the rest")
        });
        assert!(ended.is_err());
        assert!(names(&out).is_empty(), "{:?}", names(&out));

        // A save that finished leaves no note behind, and a note naming anything but a partial copy removes nothing.
        files.copy_to("p", "f", &out.join("kept.txt")).unwrap();
        assert!(names(&files.saving()).is_empty());
        fs::write(out.join(".kept.txt.zzzzzzzzzzzzzzzz.part"), b"x").unwrap();
        for (note, named) in [
            ("1", out.join("kept.txt")),
            ("2", out.join(".kept.txt.zzzzzzzzzzzzzzzz.part")),
            ("3", out.clone()),
        ] {
            fs::write(
                files.saving().join(note),
                named.to_string_lossy().as_bytes(),
            )
            .unwrap();
        }
        files.remove_unfinished_saves();
        assert_eq!(
            names(&out),
            vec![".kept.txt.zzzzzzzzzzzzzzzz.part", "kept.txt"]
        );
        assert!(names(&files.saving()).is_empty());
        // The notes' folder is no profile's.
        assert_eq!(files.usage(".saving"), Err("Invalid profile space".into()));
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn a_copy_that_fails_partway_leaves_no_file_and_keeps_the_one_that_was_there() {
        let (files, dir) = store();
        let out = dir.join("out");
        fs::create_dir_all(&out).unwrap();
        let target = out.join("report.pdf");
        let failed = write_whole(&target, &files.saving(), |to| {
            to.write_all(b"half of it")?;
            Err(std::io::Error::other("disk full"))
        });
        assert_eq!(failed, Err("disk full".to_string()));
        assert!(names(&out).is_empty(), "{:?}", names(&out));
        assert!(names(&files.saving()).is_empty());
        // A file already under that name is not cut short by a failed copy over it.
        fs::write(&target, b"the old report").unwrap();
        let failed = write_whole(&target, &files.saving(), |to| {
            to.write_all(b"half")?;
            Err(std::io::Error::other("drive removed"))
        });
        assert!(failed.is_err());
        assert_eq!(fs::read(&target).unwrap(), b"the old report");
        assert_eq!(names(&out), vec!["report.pdf"]);
        fs::remove_dir_all(dir).ok();
    }

    /// The issue: a name of 200 characters in Chinese or Japanese is 600 bytes, and a folder entry holds 255 (ext4,
    /// btrfs, APFS): the save dialog was handed a name no disk takes, and a name of 233 to 255 bytes still failed,
    /// as its hidden partial copy is 23 bytes longer. Either way Save a copy said "File name too long".
    #[test]
    fn a_long_name_in_any_script_is_saved_under_a_name_the_disk_takes() {
        let suggested = suggested_name(&format!("{}.pdf", "文".repeat(200)));
        assert!(suggested.len() <= 255, "{} bytes", suggested.len());
        assert_eq!(suggested, format!("{}.pdf", "文".repeat(83)));
        assert_eq!(
            suggested_name(&"é".repeat(150)),
            "é".repeat(127),
            "no extension: the end goes"
        );
        // Short enough in bytes and characters: as it is.
        assert_eq!(suggested_name(&"文".repeat(85)), "文".repeat(85));
    }

    #[test]
    fn a_name_the_disk_takes_is_saved_though_its_partial_copy_would_be_longer() {
        let (files, dir) = store();
        files.append("p", "f", 0, b"report").unwrap();
        let out = dir.join("out");
        fs::create_dir_all(&out).unwrap();
        // 83 characters of 3 bytes and ".pdf": 253 bytes, a name the disk takes.
        let name = format!("{}.pdf", "文".repeat(83));
        let target = out.join(&name);
        files.copy_to("p", "f", &target).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"report");
        assert_eq!(names(&out), vec![name]);
        let partial = partial_path(&target).unwrap();
        let partial = partial.file_name().unwrap().to_string_lossy().into_owned();
        assert!(partial.len() <= 255, "{} bytes", partial.len());
        assert!(
            partial.starts_with(".文") && partial.ends_with(".part"),
            "{partial}"
        );
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn the_partial_copy_is_hidden_beside_the_target() {
        let partial = partial_path(Path::new("/home/me/Downloads/photo.jpg")).unwrap();
        assert_eq!(partial.parent(), Some(Path::new("/home/me/Downloads")));
        let name = partial.file_name().unwrap().to_string_lossy().into_owned();
        assert!(
            name.starts_with(".photo.jpg.") && name.ends_with(".part"),
            "{name}"
        );
        assert!(partial_path(Path::new("/")).is_err());
    }

    /// A plain sync command runs on the window's thread (the IPC arrives in the webview's callback), so a
    /// `file_bytes_*` command that unlinks or stats files there freezes the window while it runs. Each one is
    /// `async` or `#[tauri::command(async)]`, which runs it off that thread.
    #[test]
    fn no_file_bytes_command_runs_on_the_window_thread() {
        let mut checked = 0;
        for source in [
            include_str!("file_store.rs"),
            include_str!("file_stream.rs"),
        ] {
            let lines: Vec<&str> = source.lines().map(str::trim).collect();
            for pair in lines.windows(2) {
                let Some(name) = pair[1]
                    .strip_prefix("pub fn file_bytes_")
                    .or_else(|| pair[1].strip_prefix("pub async fn file_bytes_"))
                else {
                    continue;
                };
                if !pair[0].starts_with("#[tauri::command") {
                    continue;
                }
                checked += 1;
                assert!(
                    pair[1].starts_with("pub async fn") || pair[0] == "#[tauri::command(async)]",
                    "file_bytes_{} runs on the window thread",
                    name.split(['<', '(']).next().unwrap()
                );
            }
        }
        assert!(checked >= 14, "found only {checked} file_bytes_* commands");
    }

    #[cfg(windows)]
    #[test]
    fn a_saved_copy_is_quarantined() {
        let (files, dir) = store();
        files.append("p", "f", 0, b"@echo boo\r\n").unwrap();
        let target = dir.join("run me.cmd");
        files.copy_to("p", "f", &target).unwrap();
        let mut stream = target.clone().into_os_string();
        stream.push(":Zone.Identifier");
        assert_eq!(
            fs::read_to_string(PathBuf::from(stream)).unwrap(),
            "[ZoneTransfer]\r\nZoneId=3\r\n"
        );
        assert_eq!(fs::read(&target).unwrap(), b"@echo boo\r\n");
        fs::remove_dir_all(dir).ok();
    }
}
