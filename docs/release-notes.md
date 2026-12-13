Chat, write code, and make pictures, video and sound with open AI models on your own Google Colab or Kaggle GPU.

## New in 2.35.0

- **Studio:** 115 ready-made apps for pictures, video and sound, with examples, a brush, before/after and a library.
  Use them on their own page, in Chat with `/studio`, or let the Code agent use them. The app recipes come from
  [Freefield](https://github.com/neuregex/freefield) (MIT).
- **More context:** models now use the largest context your GPU can hold, stored so that nearly twice as much fits.
- **Clearer message** when Kaggle no longer accepts a key.

## Install

Download the `.exe` file below and open it (Windows 10 or 11, 64-bit). The file is not signed, so Windows may say the
publisher is unknown: choose **More info → Run anyway**.

**First start:** you need your own key. The [guide](https://github.com/felixawesome0/cloud-ai-studio#get-started)
shows how to get one. Kaggle is the easiest.

## Good to know

- The app contains no keys. Everyone imports their own.
- The Studio and ComfyUI on Kaggle or Colab are experimental: they, and the larger context, have not been tested on a
  real Colab or Kaggle GPU yet. Please [report problems](https://github.com/felixawesome0/cloud-ai-studio/issues).
- 25 Studio apps need no key. The others need your own free Hugging Face key, and some are too big for a free GPU.
- GitHub built this file from the source code of this version. `SHA256SUMS.txt` has its checksum.
