---
section: Fixed / Chat
---
- The emoji search (the composer's emoji panel, a reaction's full picker and a status's emoji) finds emoji by words in
  the app's language too, such as "coração", "cœur", "ハート" or "心", and each emoji's tooltip names it in that
  language. English words still find them, the emoji whose English name starts with the word first ("party" 🥳,
  "flag" 🎏), as before. In Japanese, a word finds them in hiragana or katakana alike ("ねこ" as
  "ネコ"), so they show while the keyboard is still converting it. In Arabic, Arabic-Indic digits find them as ASCII
  ones do ("١٠٠" 💯), and "ه" for "ة" or "ي" for "ى" as written ("قطه" 🐈, "مستشفي" 🏥). The names are Unicode CLDR's, loaded with the panel for the app's language
  only, and the search keeps up with each key typed, the first letter too.
