package tools.ghostly.app

import org.junit.Assert.assertEquals
import org.junit.Test

class SharedTextTest {
  @Test
  fun oneText() {
    assertEquals("hello", SharedText.of("hello"))
    assertEquals("hello", SharedText.of(StringBuilder("hello")))
    assertEquals("", SharedText.of(""))
  }

  // ACTION_SEND_MULTIPLE's EXTRA_TEXT: one text per item, as `am start --esal` and other apps put it.
  @Test
  fun aListOfTextsOnePerLine() {
    assertEquals("first\nsecond", SharedText.of(arrayListOf("first", "second")))
    assertEquals("first\nsecond", SharedText.of(arrayListOf<CharSequence>(StringBuilder("first"), "second")))
    assertEquals("only", SharedText.of(arrayListOf("only")))
  }

  @Test
  fun blankAndOtherItemsLeftOut() {
    assertEquals("a\nb", SharedText.of(arrayListOf<Any?>("a", null, 7, "  ", "b")))
    assertEquals("", SharedText.of(arrayListOf<Any?>(null, 7)))
    assertEquals("", SharedText.of(emptyList<String>()))
  }

  @Test
  fun nothingElse() {
    assertEquals("", SharedText.of(null))
    assertEquals("", SharedText.of(7))
    assertEquals("", SharedText.of(arrayOf("a", "b")))
  }

  // An app that puts an EditText's text as the subject sends an Editable, which arrives as a SpannableString:
  // `getStringExtra` read it as nothing.
  @Test
  fun aTitleThatIsNotAString() {
    assertEquals("Trip notes", SharedText.title(StringBuilder("Trip notes"), null))
    assertEquals("Trip notes", SharedText.title(null, StringBuilder("Trip notes")))
    assertEquals("Trip notes", SharedText.title(7, StringBuilder("Trip notes")))
  }

  @Test
  fun theSubjectBeforeTheTitle() {
    assertEquals("subject", SharedText.title("subject", "title"))
    assertEquals("title", SharedText.title(null, "title"))
    assertEquals("", SharedText.title(null, null))
    assertEquals("", SharedText.title(arrayListOf("a"), 7))
  }

  // An app that puts its subject field as it is, empty or only spaces, and the share's name as the title: the title
  // was lost under the blank subject, and a share of that title alone was dropped without the picker opening.
  @Test
  fun aBlankSubjectGivesWayToTheTitle() {
    assertEquals("Trip notes", SharedText.title("", "Trip notes"))
    assertEquals("Trip notes", SharedText.title("  \n", StringBuilder("Trip notes")))
    assertEquals("", SharedText.title("", ""))
    assertEquals("", SharedText.title(" ", null))
  }
}
