package tools.ghostly.app

import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class SharedCopiesTest {
  @get:Rule val temp = TemporaryFolder()

  private fun copy(root: File, share: String, index: Int, name: String): File =
    File(root, "$share/$index/$name").apply { parentFile!!.mkdirs(); writeText("bytes") }

  @Test
  fun aSharesFilesNameItsFolderOnly() {
    val root = temp.newFolder("shared")
    val video = copy(root, "1000", 0, "VID_1.mp4")
    val photo = copy(root, "1000", 1, "IMG_1.jpg")
    copy(root, "1001", 0, "next.jpg")
    val outside = temp.newFile("photo.jpg")
    assertEquals(
      setOf(File(root, "1000").canonicalFile),
      SharedCopies.foldersOf(root, listOf(video.path, photo.path, "${root.path}/1001/../1000/1/IMG_1.jpg")),
    )
    // Never anything outside a share's folder: a file elsewhere, the root, a share's folder itself, a climb out.
    assertEquals(
      emptySet<File>(),
      SharedCopies.foldersOf(root, listOf(outside.path, root.path, File(root, "1000").path, "${root.path}/1000/../../photo.jpg", "/")),
    )
    copy(root, "notes", 0, "x.txt").let { assertEquals(emptySet<File>(), SharedCopies.foldersOf(root, listOf(it.path))) }
  }

  @Test
  fun aShareWithNoFileNoTextAndNoTitleIsNothing() {
    assertEquals(true, SharedCopies.nothingIn("", "", 0))
    assertEquals(true, SharedCopies.nothingIn(" ", "\n\t", 0))
    assertEquals(false, SharedCopies.nothingIn("", "", 1))
    assertEquals(false, SharedCopies.nothingIn("", "see this", 0))
    assertEquals(false, SharedCopies.nothingIn("A note", "", 0))
  }

  @Test
  fun aCopyOntoAFullDiskIsNoRoomNotUnread() {
    // A full disk as the JVM and Android say it, also when wrapped.
    // Linux has a device that always fails writes. On macOS opening that path fails for a different reason.
    val full = File("/dev/full")
    if (full.exists()) {
      val error = org.junit.Assert.assertThrows(java.io.IOException::class.java) {
        java.io.FileOutputStream(full).use { it.write(ByteArray(1)); it.flush() }
      }
      assertEquals(true, SharedCopies.noRoom(error))
    }
    assertEquals(true, SharedCopies.noRoom(java.io.IOException("No space left on device")))
    assertEquals(true, SharedCopies.noRoom(java.io.IOException("write failed: ENOSPC (No space left on device)")))
    assertEquals(true, SharedCopies.noRoom(RuntimeException("copy", java.io.IOException("write failed: EDQUOT (Disk quota exceeded)"))))
    // What the other app's stream did: not read, as before.
    assertEquals(false, SharedCopies.noRoom(SecurityException("Permission Denial: reading content://media/external/video/1")))
    assertEquals(false, SharedCopies.noRoom(java.io.IOException("No stream for content://x/1")))
    assertEquals(false, SharedCopies.noRoom(java.io.FileNotFoundException()))
  }

  @Test
  fun aFolderThatCannotBeMadeSaysWhyNotFalse() {
    val root = temp.newFolder("shared")
    val folder = File(root, "1000/0")
    SharedCopies.makeFolder(folder)
    SharedCopies.makeFolder(folder)
    assertEquals(true, folder.isDirectory)
    // Not made (here a file where a folder goes): it throws, as before the copy's open would; not for want of room.
    val blocked = File(temp.newFile("notes"), "0")
    val error = try {
      SharedCopies.makeFolder(blocked)
      null
    } catch (e: java.io.IOException) {
      e
    }
    assertEquals(true, error != null)
    assertEquals(false, SharedCopies.noRoom(error!!))
    // What it throws on a disk already full (the errno's reason): no room, not unread.
    assertEquals(true, SharedCopies.noRoom(java.nio.file.FileSystemException(folder.path, null, "No space left on device")))
  }

  @Test
  fun aStartLeavesOnlySharesTakenSinceIt() {
    val root = temp.newFolder("shared")
    // 5000: an earlier run's, numbered after this start as the clock was set back since.
    for (share in listOf("900", "1000", "1001", "5000", "junk")) copy(root, share, 0, "f")
    File(root, "stray.bin").writeText("x")
    val turns = ShareTurns<String>(1000) {}
    turns.arrive()
    assertEquals(
      setOf("900", "1000", "5000", "junk", "stray.bin"),
      SharedCopies.stale(root, turns::taken).map { it.name }.toSet(),
    )
    assertEquals(emptyList<File>(), SharedCopies.stale(File(root, "missing"), turns::taken))
  }
}
