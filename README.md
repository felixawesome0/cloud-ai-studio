# Cloud AI Studio

Chat, write code, and make pictures, video and sound with open AI models that run on **your own Google Colab or Kaggle GPU**.
You don't need a graphics card in your PC, and the app contains no keys: you use your own accounts.

[**⬇ Download for Windows**](https://github.com/felixawesome0/cloud-ai-studio/releases/latest) ·
[Get started](#get-started) · [How to use it](#how-to-use-it) · [Problems and answers](#problems-and-answers)

![The Chat page](docs/chat.png)

## What it does

| Part | What you can do |
| --- | --- |
| **Chat** | Talk to open models such as Qwen, attach documents and pictures, search the web, and make Word, Excel and PowerPoint files. The model gets the largest context your GPU can hold, and long chats are summed up so they can go on. |
| **Code** | Give the [OpenHands](https://github.com/OpenHands) coding engine a task in a folder on your PC. It writes files, runs commands and tests the result in a built-in browser. |
| **Studio** | 115 ready-made apps for pictures, video and sound: effects, product shots, upscaling, slow motion, music and more. *New and experimental on Colab and Kaggle.* |
| **ComfyUI** | Make pictures and 2–5 second videos, or use your own ComfyUI workflows. *New: running it on Colab or Kaggle is still experimental.* |
| **Local API** | Use the same models in other programs through an OpenAI-compatible address on your PC. |

## What you need

- Windows 10 or 11 (64-bit).
- **One** of these free accounts:

| | Kaggle (easiest) | Google Colab |
| --- | --- | --- |
| Key | One file, about 1 minute | Your own Google key, about 10 minutes |
| GPU | 2 × T4 (30 GB) | Usually one T4 (15 GB) |
| Free time | About 30 hours a week | Varies; Google doesn't publish it |
| Starting | By itself | You click **Run all** in the notebook once per session |
| Also needed | A phone number verified on Kaggle | A Google account |

## Get started

### 1. Install the app

1. Download `Cloud-AI-Studio-Setup-….exe` from the [latest release](https://github.com/felixawesome0/cloud-ai-studio/releases/latest).
2. Open it. Windows may say the publisher is unknown, because the file is not signed. To go on, choose
   **More info → Run anyway**. If you prefer not to, [run it from the source](#run-it-from-the-source).
3. Choose where the app is installed and where it keeps your chats and files.

### 2. Get your key

**Kaggle**

1. Sign in on [kaggle.com](https://www.kaggle.com) and verify your phone number under **Settings**. Without this,
   Kaggle gives you no GPU.
2. In **Settings → API**, choose **Create New Token**. You get a `kaggle.json` file or a token.

**Google Colab**

1. Create a project in the [Google Cloud console](https://console.cloud.google.com/projectcreate). It is free.
2. Switch on the [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com) for it.
3. Fill in the [consent screen](https://console.cloud.google.com/auth/overview) and choose **External**. Then click
   **Publish app** under **Audience**, or Google ends your sign-in every 7 days.
4. Under [Clients](https://console.cloud.google.com/auth/clients), create a client of type **Desktop app** and
   download its JSON file.

### 3. Run the setup wizard

The wizard opens the first time you start the app. Later you find it under **Accounts → Open setup wizard**.

1. Choose Kaggle or Google Colab.
2. Import your key: `kaggle.json` for Kaggle, or **Import Google key…** and then **Sign in with Google** for Colab.
3. Test which GPUs are free.
4. Choose the kind of models you want, then let the wizard install and test one.

The first start takes several minutes, because the model is downloaded to the GPU machine, not to your PC.

![The Accounts page, where you import your key](docs/accounts.png)

## How to use it

### Chat

Type and press Enter. The context is set to **Largest that fits** by default: it is stored in 8-bit numbers, so nearly
twice as much fits as before. You can set a size for each model in its settings. You can also ask for things directly:

- `Summarize this document` (attach the file with **+**)
- `Make an Excel sheet for a monthly budget`
- `Make a picture of a lighthouse at sunset`
- `Animate this picture` (attach the picture)

### Code

![The Code page](docs/code.png)

1. Switch to Code with the **</>** button at the top left.
2. The first time, install OpenHands with the button on the page (about 500 MB, in the app's own folder; it adds
   the small tool uv with winget if you don't have it).
3. Open a folder and describe what you want, for example `Make a to-do page and test it in the browser`.
4. Choose how much it may do by itself:

| Setting | What it means |
| --- | --- |
| Ask for every change | Nothing is written or run without your OK. |
| Edit files, ask for commands | It edits files in the folder freely and asks before it runs commands. |
| Work without asking | It works alone. Use this only in a folder you have a backup of. |

Commands that can delete a lot, files outside the folder and other websites ask in every setting. Bigger models
(14B and up) write much better code.

### Studio

![The Studio page](docs/studio.png)

Open **Studio** in the menu and choose an app. Click **Fill in the example** to try it, or add your own picture, clip or
words, then click **Generate**. Results are kept in the **Library**, and one app's result can be used in another.

![An app in the Studio](docs/studio-app.png)

- A label on each app shows if it fits a free GPU: **Free GPU**, **Free GPU, slow**, **May not fit** or **Bigger GPU**.
- 25 apps work without any key. The others use models whose makers ask you to accept a license: import your own free
  Hugging Face key under **Models & key**. The key stays encrypted on your PC and is never sent to a GPU machine.
- In Chat: attach a picture and write `/studio remove background`. In Code, the agent can use the same apps.
- Your own ComfyUI works too. It needs the model files listed under **How it works** in each app.

The app recipes and examples come from [Freefield](https://github.com/neuregex/freefield) (MIT). Only make pictures,
video or voices of people who agreed to it.

### ComfyUI

![The ComfyUI page](docs/comfyui.png)

Open the **☰** menu and choose **ComfyUI**. Describe a picture or video, choose a model and click **Make**. Under
**Where ComfyUI runs**, choose one:

- **Your GPU accounts:** nothing to install on your PC. The first result takes several minutes longer, because 7–18 GB
  of models are downloaded on the GPU machine.
- **Your own ComfyUI:** enter its address, for example `http://127.0.0.1:8188`. You can also open its editor there.

To use your own workflow, choose **File → Export (API)** in ComfyUI and add that file under **My workflows**.

### Other programs

Under **Settings → Windows apps & API** you find the address and key for programs that work with OpenAI's API. The
address is normally `http://127.0.0.1:8765/v1` and only works on your PC.

## Your keys and files

- Kaggle tokens and Google sign-ins are encrypted with your Windows account and stay on your PC. Your imported Google
  key file is kept in the app's own folder, not encrypted, so protect your Windows account.
- In Google Drive, the app can only see files that it created itself.
- Models run on Colab or Kaggle, so your messages and the files you attach are sent to your GPU machine there. Don't
  use the app for anything that must not leave your PC.
- Never share `kaggle.json` or your Google key file. If one gets out, delete the key on Kaggle or Google and make a new one.

## Please follow the rules of Colab and Kaggle

- Kaggle allows one account per person. Add another person's account only if they agreed to share it.
- Colab doesn't allow several free accounts to get around its limits. Read [Colab's FAQ](https://research.google.com/colaboratory/faq.html).
- Don't make sexual or other forbidden content on their machines. Accounts can be banned for it.

This project is not connected with Google, Kaggle, OpenHands, ComfyUI or Freefield.

## Problems and answers

| Problem | What to do |
| --- | --- |
| "Kaggle does not accept the key … any more" | Sign in on kaggle.com and check the account. Then create a new key under **Settings → API** and import it. |
| "Waiting for a Kaggle GPU" for a long time | Kaggle is busy. Wait, try again later, or choose another GPU type for the account. |
| Kaggle gives no GPU at all | Verify your phone number on kaggle.com. Also check that you have GPU hours left this week. |
| I stopped a job, but Kaggle still shows it | Some Kaggle keys can't cancel jobs. The app shows a link to the job's page, where you can cancel it. |
| Google asks me to sign in every week | Your Google key is in "Testing" mode. Click **Publish app** under **Audience**. |
| Colab stays offline | Click **Run all** in the notebook that the app opened. Google doesn't let apps do this. |
| "Port 8765 is already used by another program" | Choose another port under **Settings → Windows apps & API**. |

Something else? [Open an issue](https://github.com/felixawesome0/cloud-ai-studio/issues). Please don't paste keys or
tokens there: everyone can read it.

## Run it from the source

You need [Node.js](https://nodejs.org) 22 or newer and Git.

```powershell
git clone https://github.com/felixawesome0/cloud-ai-studio.git
cd cloud-ai-studio
npm install
npm start
```

`npm test` runs the tests (some need Python 3). `npm run dist` makes the Windows setup file in `dist/`.

| Folder | What is in it |
| --- | --- |
| `src/main` | Accounts, GPU jobs, files, the local API, OpenHands, ComfyUI and the Studio |
| `src/renderer` | The window: Chat, Code and the other pages |
| `test` | The tests |

## License

The code in this repository is under the [MIT license](LICENSE). The setup file also contains other open-source
programs with their own licenses, among them [MuPDF](https://mupdf.com) (AGPL-3.0) and
[FFmpeg](https://ffmpeg.org) (GPL-3.0). Keep to those licenses when you pass on the setup file or a changed version.
The Studio's app recipes and examples are from [Freefield](https://github.com/neuregex/freefield) (MIT, see
[its license](src/main/freefield/LICENSE)). The fonts Archivo and Inter are
under the [SIL Open Font License](src/renderer/fonts/OFL.txt). Models have their own licenses too: see each model's page on Hugging Face.
