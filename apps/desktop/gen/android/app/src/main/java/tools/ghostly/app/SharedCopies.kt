package tools.ghostly.app

import java.io.File
import java.nio.file.Files

/**
 * The copies of shares from other apps in the app's cache (GhostlyHostPlugin `shared`): a folder per share under the
 * root, named by the share's number, holding a folder per file. Which of them may go. Plain Kotlin, so a JVM unit
 * test reads it.
 */
object SharedCopies {
  /** The share folders the files at `paths` are in. A path outside the root, or not in a share's folder, names none. */
  fun foldersOf(root: File, paths: List<String>): Set<File> {
    val top = root.canonicalFile
    return paths.mapNotNull { path ->
      val file = File(path).canonicalFile
      var folder: File? = file
      while (folder != null && folder.parentFile != top) folder = folder.parentFile
      folder?.takeIf { it != file && it.name.toLongOrNull() != null }
    }.toSet()
  }

  /**
   * Whether a share has nothing for the page: no file copied, no text, no title (as the page's `isEmptyShare`). Such a
   * share is never handed over: the page would drop it anyway.
   */
  fun nothingIn(title: String, text: String, files: Int): Boolean = files == 0 && text.isBlank() && title.isBlank()

  /**
   * Whether a copy failed for want of room on the device (ENOSPC, EDQUOT; Android's "write failed: ENOSPC (No space
   * left on device)", the JVM's "No space left on device"), not for the stream it read: sharing it again fails the
   * same way until there is space, so the page says so apart from what it could not read.
   */
  fun noRoom(error: Throwable): Boolean =
    generateSequence(error) { it.cause }.take(8).any { NO_ROOM.containsMatchIn(it.message ?: "") }

  private val NO_ROOM = Regex("ENOSPC|EDQUOT|No space left on device|Disk quota exceeded")

  /**
   * Makes a copy's folder and the ones above it. File.mkdirs only says false; a disk already full refuses a new folder
   * (ext4 a block, f2fs a node block for it), and then the copy's open fails with ENOENT, read as `unread`. This throws
   * the errno's reason instead ("…: No space left on device"), which [noRoom] reads.
   */
  fun makeFolder(folder: File) {
    Files.createDirectories(folder.toPath())
  }

  /**
   * What earlier runs left under the root: everything but the folders of shares this run `taken`. Asked after the
   * listing, so a share that arrives meanwhile counts as taken for any folder of its that is listed.
   */
  fun stale(root: File, taken: (Long) -> Boolean): List<File> =
    root.listFiles()?.filter { it.name.toLongOrNull()?.let(taken) != true } ?: emptyList()
}
