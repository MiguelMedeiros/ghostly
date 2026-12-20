package tools.ghostly.app

/**
 * A share's text from its EXTRA_TEXT extra read untyped (GhostlyHostPlugin `shared`). ACTION_SEND puts one
 * CharSequence there; ACTION_SEND_MULTIPLE may put a list of them, one per item (Android's `get*ArrayListExtra`), and
 * `getCharSequenceExtra` reads that list as nothing: the text was lost, and a share of texts only never opened the
 * Share to… picker. The list's texts come one per line; anything else is no text. Plain Kotlin, so a JVM unit test
 * reads it.
 */
object SharedText {
  fun of(extra: Any?): String = when (extra) {
    is CharSequence -> extra.toString()
    is Collection<*> -> extra.filterIsInstance<CharSequence>().map { it.toString() }.filter { it.isNotBlank() }.joinToString("\n")
    else -> ""
  }

  /**
   * A share's title: its EXTRA_SUBJECT, else its EXTRA_TITLE, read untyped too. An app that puts a field's text there
   * (an EditText's Editable) sends styled text, which comes as a SpannableString, not a String: `getStringExtra` read
   * it as nothing, so the title was lost, and a share of that title alone never opened the Share to… picker. A blank
   * subject (an empty field put as it is) is no subject: the title is read then, not lost under it.
   */
  fun title(subject: Any?, title: Any?): String =
    listOf(subject, title).firstNotNullOfOrNull { extra -> (extra as? CharSequence)?.toString()?.takeIf { it.isNotBlank() } } ?: ""
}
