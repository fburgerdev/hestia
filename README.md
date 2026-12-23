# Hestia

Hestia is a single-user chat app you run on your own machine. Create a thread, get a streaming reply, and return to it later. The server stores each thread as a readable JSON file in the same checkout as the app.

## Run on your machine

Install Node.js 22.18 or newer, then run these commands on the machine that will host Hestia:

```sh
git clone https://github.com/fburgerdev/hestia.git
cd hestia
cp .env.example .env
```

In `.env`, set `HESTIA_MODEL` to an API model ID your provider supports, and set `OPENAI_API_KEY` to your provider key. The default endpoint is OpenAI. To use an OpenAI-compatible provider, set `OPENAI_BASE_URL` to its API base URL, typically ending in `/v1`. A local endpoint that needs no API key can leave `OPENAI_API_KEY` blank. Hestia sends the current thread to the model endpoint for each reply.

```sh
npm start
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). On Windows PowerShell, use `Copy-Item .env.example .env` and `npm.cmd start`.

## Connect from your desktop

Hestia listens on the host’s loopback interface. Keep an SSH tunnel open from your desktop to the host:

```sh
ssh -N -L 127.0.0.1:3000:127.0.0.1:3000 user@your-machine
```

Then open [http://127.0.0.1:3000](http://127.0.0.1:3000) on your desktop. For a dedicated window, use your browser’s option to install the page as an app or create a shortcut that opens in its own window.

## Keep your history

Hestia writes the user message before contacting the model and saves the completed reply when it arrives. If a reply fails, reopen the thread and choose **Retry reply** to continue from the saved message. Run one Hestia process per checkout.

Copy `threads/*.json` to back up your conversations. While the GitHub repository is public, leave the transcript ignore rule in place. To version chats together with the code, make the repository private first, remove the `/threads/*.json` rule from `.gitignore`, then stage the transcripts you want to keep. A push shares those transcripts with everyone who has access to that repository.

```sh
git add .gitignore threads/
git commit -m "Save Hestia threads"
git push
```

## Test

`npm test` runs the workflow against a local mock model endpoint and uses a temporary history directory.
