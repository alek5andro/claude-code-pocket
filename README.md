# Claude Code Pocket

Use the Claude Code that runs on **your own computer** from your phone's browser.

You get your real sessions, in your real project folder, with your own files and tools. You can pick up a chat you started in VS Code or the terminal, send photos and documents from your phone, and download files the agent makes.

> Unofficial community project. It is not affiliated with or endorsed by Anthropic. It drives the official `claude` CLI you already have installed and signed in to.

## How it works

```
 phone browser  ──►  Firestore (your Firebase project)  ◄──  agent on your computer  ──►  claude -p
   web/index.html        commands / live / history            agent/agent.js
```

- **The web page** (`web/`) is a static page on Firebase Hosting. You sign in with one email/password account. Messages go into a `commands` collection.
- **The agent** (`agent/agent.js`) runs on your computer and listens to `commands`. It starts `claude -p --resume <session>` in the folder you choose, streams the answer to a `live` document while it works, and then publishes the chat history.
- **Sessions are the ones Claude Code already keeps** in `~/.claude/projects/...`. A chat started from the phone also shows up in VS Code, and the other way round.

No inbound port is opened on your computer. The agent only makes outbound connections to Firestore.

## Features

- Chat list, search, and tabs, with a live "working…" view that shows each tool step
- Resume any existing Claude Code session in the configured folder
- Photos (resized on the phone) and documents up to 20 MB, saved on the computer and passed to Claude
- `node agent/send-file.js <file>` gives you a sign-in-protected download link for a file on the computer
- Switch the permission mode and model from the phone
- Plan usage (5-hour and weekly windows) shown in the header
- Stop button that kills the run on the computer
- Light and dark themes, built for phones first

## Requirements

- Node.js 18 or newer
- [Claude Code](https://docs.claude.com/en/docs/claude-code) installed and signed in on the computer (CLI or the VS Code extension)
- A Firebase project (the free Spark plan is enough for one person)

## Setup

1. **Firebase project**
   - Create a project. Enable **Firestore** and **Authentication → Email/Password**.
   - In Authentication, add **one user**, which is you, and copy its **UID**.
   - Add a **Web app** and copy its config.
   - In Project settings → Service accounts, generate a **private key** and save it as `agent/service-account.json`.

2. **Lock down Firestore.** In `firestore.rules`, replace `OWNER_UID` with your UID.

3. **Web page config**
   ```sh
   cp web/config.example.js web/config.js   # then fill it in
   ```

4. **Deploy the page and rules**
   ```sh
   npm i -g firebase-tools
   firebase login
   firebase use --add            # pick your project
   firebase deploy --only hosting,firestore:rules
   ```

5. **Agent**
   ```sh
   cd agent
   cp config.example.json config.json   # set projectId, cwd (your project folder) and webUrl
   npm install
   cd ..
   ./start.sh        # Windows: start.bat
   ```
   Open `https://<your-project>.web.app` on your phone and sign in.

### Agent config (`agent/config.json`)

| Key | Meaning |
|---|---|
| `projectId` | Your Firebase project id |
| `databaseId` | Firestore database id, `(default)` unless you made a named one |
| `serviceAccount` | Path to the service account key, relative to `agent/` |
| `cwd` | The folder Claude Code runs in. Its sessions are the ones listed. |
| `permissionMode` | `default`, `auto`, `acceptEdits`, `plan` or `bypassPermissions`. You can change it from the phone. |
| `model` | `""` for Claude Code's default, or a model id |
| `claudePath` | Optional full path to the `claude` binary. Otherwise the VS Code extension's binary, `~/.local/bin/claude` or `PATH` is used. |
| `showInVsCode` | Tags runs so they appear in the VS Code extension's session list |
| `webUrl` | Your page's URL, used for printed links |

## Security: read this

This tool lets whoever signs in to the page **run Claude Code on your computer**, with the permission mode you pick.

- Keep exactly **one** user in Firebase Authentication, with a strong password, and keep `firestore.rules` locked to that UID. Turn off sign-up for anyone else.
- Prefer `default`, `acceptEdits` or `plan` modes. In headless mode, `default` denies tools that would need approval. **`bypassPermissions` from a phone is dangerous.** Use it only on a machine and folder you can afford to lose.
- Never commit `agent/service-account.json`, `agent/config.json` or `web/config.js`. They are in `.gitignore`.
- Uploaded files are written to `uploads/` on the computer and deleted from Firestore once the agent picks them up. Downloads made with `send-file.js` stay in Firestore until you delete them.

## Limits

- One computer and one project folder per agent. To use another folder, run a second agent with its own config and `lockPort`.
- History shown on the page is trimmed to fit Firestore's 1 MiB document limit. The full session stays on disk.
- Tool permission prompts are not forwarded to the phone yet. A tool that needs approval is denied, and the page tells you which one.

## Roadmap ideas

- Forward permission prompts to the phone (approve or deny)
- Several folders or projects in one agent
- Firebase Storage for large attachments
- Push notifications when a run finishes

Contributions are welcome. Open an issue or a pull request.

## License

MIT
