---
section: Fixed / CLI
---
- `ghostly file send --voice` with an AAC voice note in a plain `.aac` file (ADTS) measures its length and waveform
  from the sound: it was read as an MP3, so a 7.3 second note went out as 0.3 seconds with a waveform of noise. It
  is read through ffmpeg now, as an `.m4a` is; without ffmpeg, give its length as `--voice <ms>`.
