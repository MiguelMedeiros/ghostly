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
}
