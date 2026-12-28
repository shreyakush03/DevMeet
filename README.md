# DevTinder

REST API for "Tinder for developers": sign up, browse other developers, send and review connection requests, chat with your matches, share your projects, and ship small goals together. Built with Express 5 and MongoDB (Mongoose 9).

## Setup

Requires Node.js 20.19 or newer and MongoDB 6.0 or newer.

```bash
npm install
cp .env.example .env   # then edit the values
npm run seed           # optional: dummy users for a local database
npm run dev
```

## Environment variables

| Name | Description |
| --- | --- |
| `PORT` | Server port (default `7777`) |
| `DB_CONNECTION_STRING` | MongoDB connection string. If the connection fails, `mongodb://127.0.0.1:27017/devTinder` is used |
| `FRONTEND_URL` | Origin allowed by CORS, with credentials, and the site that [password reset](#forgot-password) links point at (default `http://localhost:5173` for those) |
| `JWT_SECRET` | Secret used to sign login tokens. Required |
| `NODE_ENV` | Set to `production` to send the cookie with `Secure` and `SameSite=None` (requires HTTPS) |
| `REQUIRE_EMAIL_VERIFICATION` | Set to `true` to turn [email verification](#email-verification) on. Off by default, and for any other value |
| `APP_URL` | Public URL of this API, used in verification links (default `http://localhost:<PORT>`). Required in production when verification is on |
| `RESEND_API_KEY` | [Resend](https://resend.com) API key for the verification and [password reset](#forgot-password) emails. Required in production when verification is on, and needed there for password reset either way. When empty elsewhere, the link is printed to the console |
| `EMAIL_FROM` | Sender address of both emails (default `DevMeet <onboarding@resend.dev>`). Required in production when verification is on |
| `SIGNUP_LIMIT` | Accounts one IP can create per hour (default `5` in production, `100` otherwise). Failed signups don't count |
| `TRUST_PROXY` | Number of proxies in front of the server, usually `1` on hosts such as Render. Leave unset when there is none |
| `FRONTEND_DIR` | Folder of the built frontend. When set, this server also serves the website and the API moves under `/api`, with live chat at `/api/socket.io`. `FRONTEND_URL` and `APP_URL` then default to the address Render reports |
| `GOOGLE_CLIENT_ID` | OAuth client ID for [Google login](#continue-with-google). Optional: without it `POST /auth/google` answers `503` |

To put it online, see [DEPLOY.md](DEPLOY.md).

Over the signup limit, `POST /signup` answers `429`. Without `TRUST_PROXY` behind a proxy, all users share one IP and so one limit. Counts are kept in memory: they reset on restart and are not shared between instances.

Resend's `onboarding@resend.dev` sender only delivers to the Resend account owner's own address. To email real users, verify a domain in Resend and set `EMAIL_FROM` to an address on it.

Each email inbox gets one account. For `gmail.com` and `googlemail.com`, dots and a `+tag` in the name are ignored and the two domains count as the same; other addresses are only compared without regard to case. Login still uses the address as it was registered.

## Adults only (18+)

DevMeet is for people aged 18 and over. Ages are self-declared: nothing checks that they are true.

`POST /signup` requires `age`, a whole number sent as a JSON number, and `PATCH /profile/edit` takes only such a value, which can't be removed. Refusals are `400` text, prefixed `ERROR : ` on signup and `Error : ` on edit, and nothing is stored:

| Age | Text |
| --- | --- |
| Under 18 | `You must be 18 or older to use DevMeet` |
| Missing on signup, not a whole number, or over 100 | `Enter your age as a whole number up to 100` |

Accounts without an age (older ones and new Google users) can log in, but apart from the public endpoints they can only use `/profile/view`, `/profile/edit` and `/profile/password` until they add one. Everything else answers `403` `{message, code}`:

| Code | Message | When |
| --- | --- | --- |
| `AGE_REQUIRED` | `Add your age to continue` | No age is stored |
| `UNDER_AGE` | `You must be 18 or older to use DevMeet` | The stored age is under 18 |

A stored age under 18 can't be changed: `PATCH /profile/edit` answers `403` `UNDER_AGE` to a different `age`. Other fields stay editable.

What others see:

- Users without an age of 18 or more are left out of `/feed` and `/feed/projects`, and `POST /request/send` to them answers like a nonexistent user (`404`).
- Users with a stored age under 18 are also left out of `/user/connection`, `/user/requests/received`, `/chat/unread` and `/notifications`, chatting with them answers `403`, and they can't be invited to a sprint. Requests and sprints that already exist with them answer `404`, and those sprints are left out of `/sprints`. Connections who merely lack an age stay in those lists and can be written to.

Nothing is deleted.

## Block, report and unmatch

**Block.** A block hides two people from each other, whichever of them made it: `/feed`, `/feed/projects`, `/user/connection`, `/user/requests/received`, `/chat/unread`, `/notifications` and `/sprints` leave the other out. Acting on them answers as if the user, request or connection didn't exist (`404` for `/request/send`, `/request/review` and `/sprints/:id`, `403` for chat and sprint invitations), so a block is never revealed. The connection and messages are kept, and unblocking brings them back. An open sprint between the two is cancelled, which counts against neither track record, and stays cancelled.

**Unmatch.** `DELETE /connections/:userId` marks the accepted request as `rejected`, so the two don't return to each other's feed and can't send new requests, and cancels their open sprint. Messages are kept but can't be read. Finished sprints stay visible, as do the projects of a public account.

**Report.** `POST /reports` takes `{userId, reason, details?, block?}`. `reason` is `spam`, `harassment`, `fake_profile`, `inappropriate`, `underage` or `other`; `details` is up to 1000 characters and required for `other`; `block: true` also blocks. Anyone can be reported, also across a block, and they are never told. Each user can send 10 an hour (failed requests count too; kept in memory).

Reports are read on the server with `npm run reports`, which lists the open ones, oldest first, and closed with `npm run reports -- --close <id>`. It works on whichever database `DB_CONNECTION_STRING` names and prints no email addresses.

These endpoints answer errors as `{message}`: `400` for an invalid request (`Invalid userId`, blocking or reporting yourself), `404` `User not found` or `Connection not found`, `429` over the report limit and `500` `Please try again later`.

## Suspending accounts

The owner of the app suspends someone on the server, usually after reading `npm run reports`. There is no admin page or endpoint.

| Command | What it does |
| --- | --- |
| `npm run suspend -- <username or user id>` | Suspend an account. A leading `@` and the case of a username don't matter; 24 hex digits are taken as an id |
| `npm run suspend -- --undo <username or user id>` | Lift the suspension |
| `npm run suspend -- --list` | List suspended accounts: username, id and date |

Like `npm run reports`, it works on whichever database `DB_CONNECTION_STRING` names and prints no email addresses.

Suspending ends every session and any password reset link, cancels the person's open sprints (which counts against nobody's track record) and closes the open reports against them. Running it again keeps the first date and repeats the cleanup. Undoing it brings back everything else, but sessions stay ended, reports closed and sprints cancelled.

A suspended user can't get in:

- `POST /login` answers `403` `{message: "This account has been suspended", code: "ACCOUNT_SUSPENDED"}`, only after the right password. `POST /auth/google` answers the same and leaves the account as it is.
- Every endpoint that needs a login answers `401` with that body.
- `POST /password/forgot` and `POST /password/reset` answer as usual, but no link is mailed and an earlier one doesn't work. A new signup for the inbox is refused. Verifying the email lifts nothing.

To others a suspended user is hidden in the places where [users under 18](#adults-only-18) are, with the same answers. Nothing is deleted. `GET /blocks` still lists them, and they can still be reported.

## Profile photos

`PUT /profile/photo` takes the image itself as the body, with `Content-Type` `image/jpeg`, `image/png` or `image/webp`, up to 5 MB. It is turned upright, cropped to at most 640x640 without enlarging, flattened onto white and re-encoded as a JPEG without any metadata, so GPS positions are not kept. An animation keeps its first frame. It answers `{message: "Photo saved", user}`, and `photoUrl` is then a path on this API, `/photos/<userId>?v=<random>`, new on each upload, which the client puts the API's address in front of.

`DELETE /profile/photo` answers `{message: "Photo removed", user}` and clears `photoUrl`, wherever it came from. It can be repeated.

`GET /photos/:userId` needs no login, so that an `<img>` can use it. It answers `404` when there is no photo, or its owner is [suspended](#suspending-accounts), [under 18](#adults-only-18) or deleted. Browsers may keep a photo for a day, also after it stops being served, and blocks don't apply to it.

`PATCH /profile/edit` still takes `photoUrl`: `""`, the stored value or a full `http(s)` address of up to 2000 characters. Anything else gets `400` `Error : Enter a full http:// or https:// photo address`. Changing it away from an uploaded photo deletes that photo, as does a [Google login](#continue-with-google) taking an account over.

Upload errors are `{message, code}`:

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `INVALID_IMAGE` | Empty or damaged, another format such as SVG, GIF or HEIC (whatever it was called), or over about 50 million pixels |
| 413 | `TOO_LARGE` | Over 5 MB |
| 415 | `UNSUPPORTED_TYPE` | Another or no `Content-Type` |
| 429 | `TOO_MANY_REQUESTS` | 20 uploads an hour per user. Counts are kept in memory |
| 500 | `SERVER_ERROR` | Try again later |

**Storage.** Photos are kept in MongoDB, in their own `photos` collection, one per user and roughly 50 to 100 KB each: about 50 to 100 MB for 1,000 users. Changes to one account's photo are queued in memory, so with several instances, simultaneous changes can leave a leftover photo or a link without one.

## Usernames

Signup requires a unique `username`: 3-20 letters, numbers or `_`, starting with a letter. It is stored in lowercase, so it is unique regardless of case. `admin`, `root`, `support`, `devmeet`, `api`, `null`, `undefined` and `me` are reserved and reported as taken.

Accounts created before usernames existed have none and keep working. They can add one with `PATCH /profile/edit`; a username can be changed but not removed. New Google users get one made from their Google name and random digits, never from their email address. Linking an existing account without a username gives it one too.

`GET /username/available?username=` answers `{available, message}` without login, up to 60 times a minute per IP.

## Dummy users

`npm run seed` adds 12 developer profiles to a local database, such as `asha@devmeet.test` (username `asha`), all with the password `Dummy@1234`, and prints the logins. `asha` and `ravi` are connected and have a short chat whose last message `ravi` hasn't read, and `asha` has 3 pending requests. Six of them have a project, three of those on public accounts. There are three [trial sprints](#trial-sprints): a shipped and an active one between `asha` and `ravi`, and a shipped one between `kabir` and `zoya`, who aren't connected. The shipped ones have kudos (`asha` can still give hers), and on the active one `ravi` is asking `asha` for 3 more days. Running it again adds no duplicates and leaves other accounts alone; if a real user has one of the usernames, the dummy gets a variant such as `asha_dev`.

`npm run seed:clean` removes the `@devmeet.test` users, and their projects, sprints, requests, messages, blocks, reports and photos.

Both refuse to run when `NODE_ENV` is `production` or `DB_CONNECTION_STRING` doesn't point at `localhost`, `127.0.0.1` or `[::1]`.

## Projects

Users can add projects, which others see in `GET /feed/projects`: those of your connections, and those of every account with `isPublic` set. Your own are left out. Accounts are private until their owner sends `{isPublic: true}` to `PATCH /profile/edit`. The setting only affects projects: the developer feed shows everyone either way.

A project has a `title` (up to 80 characters), a `description` (up to 1000), and optionally `techStack` (up to 10 names), `repoUrl` and `liveUrl` (`http://` or `https://`; an empty string removes a link).

## Feed order

`GET /feed` shows the users with the most skills in common with yours first, and those with equally many by `_id`. Without skills of your own, everyone is in `_id` order. Each user carries `sharedSkills`: the skills you have in common, spelled and ordered as in their `skills`, each once, and `[]` when there are none. Skills are compared as whole names, ignoring case and surrounding spaces: `react` is `React`, not `React Native`.

## Search and filters

`GET /feed` takes these optional parameters. A user must match all that are given, and `page` and `limit` apply to the matches. An empty value counts as not given.

| Parameter | Matches |
| --- | --- |
| `q` | Up to 50 characters. Each word must be the start of a word in `firstName` or `lastName` (words are separated by spaces or `-`), or the start of `username`. A leading `@` on a word is ignored |
| `skills` | Comma separated, up to 10 names of up to 50 characters. Users with any of them: `react` matches `React`, not `React Native` |
| `gender` | `male`, `female` or `others` |
| `minAge`, `maxAge` | Whole numbers from 18 to 100, `minAge` not above `maxAge`. Users without an age of 18 or more are [never in the feed](#adults-only-18) |

Matching ignores case. An invalid or repeated parameter gets `400` `{message}`.

## Instant messages and online status

The server also runs [Socket.IO](https://socket.io) on the same port, at the default path `/socket.io`. Connect with credentials, so that the login cookie is sent. The handshake lets in the same logins as the other endpoints that need an [adult](#adults-only-18); everyone else gets `connect_error` `Please login`. Browsers must come from `FRONTEND_URL` or from the server's own host (a proxy that serves the API on the frontend's domain).

| Event | Direction | Data |
| --- | --- | --- |
| `message` | To the recipient and the sender, all tabs | The message, as `data` of `POST /chat/:userId`. Sending still goes through that endpoint |
| `read` | To the reader's own tabs only | `{userId}`: whose chat was marked as read. The sender is never told |
| `typing` | From client, then to the other user | `{userId}`: the recipient when sent, the person typing when received. Connections only, at most one a second per socket |
| `sprint` | To both members of a [sprint](#trial-sprints), all tabs | `{sprintId}`: it changed |
| `presence` | To connections | `{userId, online}`: on the first tab, and about 5 seconds after the last one closes. A block or unmatch sends `online: false` to both |
| `presence` | From client, with acknowledgement | Send `{userIds}` (up to 200), get `{online: [ids]}`. Only your connections can appear in it. Over 10 questions in 10 seconds go unanswered |

A password change or reset, and a [Google login](#continue-with-google) taking an account over, disconnect all of the account's sockets; suspension and an expired login do so within about a minute. Socket.IO doesn't reconnect by itself after the server disconnects it (reason `io server disconnect`), so the client calls `socket.connect()`, which works if it has a valid cookie. After `/logout` the client disconnects itself. Events missed while disconnected are not sent again: fetch them over the REST endpoints.

**One process only.** Who is online and who gets an event is kept in memory, so with several instances, users on different ones would not reach each other. A proxy in front of the server must pass `/socket.io` through and allow the websocket upgrade.

## Trial sprints

Two connected users agree on a small goal with a deadline, split it into tasks, check in, and both confirm that it shipped.

- The inviter sends a `goal` (up to 120 characters), `durationDays` (3, 7 or 14) and 2 to 10 tasks, at least one for each. The clock starts when the other accepts.
- A pair has one open (invited or active) sprint at a time. A user can have 10 unanswered invitations and send 30 an hour.
- Only its owner can tick off a task. Each member can check in once per UTC day.
- While it is active, each member can add tasks for themselves (10 in all), and rename or delete their own unfinished ones. Each keeps at least one. Adding, deleting or reopening a task withdraws the confirmations.
- When all tasks are done, both confirm.
- A sprint still active 2 days after its end is `expired`. This is applied when sprints or records are next read, so no scheduled job is needed.

Users in `GET /feed`, `/user/connection`, `/user/requests/received` (on `fromUserId`) and `/profile/view`, and `PATCH /profile/edit`, carry a `sprintRecord` of `{shipped, total, partners, kudos}`. `total` is the shipped and expired sprints, plus those the user left (leaving never counts against the other member). `partners` is the number of different people shipped with. `kudos` is up to 3 `{tag, count}`, the most received first, `count` being the number of different people who gave the tag.

**More time.** Either member of an active sprint, also in the 2 days after its end, can ask for 1, 3 or 7 more days; the other accepts or declines, and the requester can withdraw. Accepted days are added to the end, or to now if that has passed. A sprint can be extended twice. One request can wait at a time, and each member can make one per sprint per UTC day, whatever became of it.

**Kudos.** After a sprint ships, each member can give the other 1 to 3 of `reliable`, `communicator`, `problemSolver`, `cleanCode`, `creative` and `helpful`, once. There is no free text.

A sprint carries `extension` (`null`, or `{days, status, isMine, requestedAt}` while it is active; a declined one is only shown to who asked), `extensionsLeft`, and `kudosGiven` and `kudosReceived` (lists of tags).

The routes for adding and deleting tasks, more time and kudos allow 60 requests an hour per user in all (`429`; kept in memory).

**Live updates.** After every change to a sprint, both members' [sockets](#instant-messages-and-online-status) get `sprint` `{sprintId}`, to fetch it again. Expiry, and a sprint cancelled by a block, unmatch or suspension, send nothing.

## Email verification

Verification is **on hold** by default, and switched on with `REQUIRE_EMAIL_VERIFICATION=true`.

While it is off, signup stores the account as unverified but sends no email, the account can log in and is treated like any other, no signup replaces an existing account, and `POST /verify-email/resend` sends nothing. Accounts created then have to use the resend endpoint to get a link if verification is switched on later. Note that [Google login](#continue-with-google) still treats them as unverified: it takes such an account over and removes its password.

While it is on, the rest of this section applies.

New accounts created with a password must verify their email address before they can log in (`403` until then). Signup sends a link that is valid for 24 hours. Opening it shows a button, and pressing the button verifies the account, so mail scanners that follow links don't. The email is sent in the background: a mail failure is logged, signup still succeeds, and the user can request a new link.

Unverified users are left out of the feed and can't be sent requests. Once an unverified account's link has expired, a new signup for that inbox replaces it. Accounts created before verification was added count as verified.

## Passwords

`PATCH /profile/password` takes `{currentPassword, newPassword}`. An account without a password (created with Google) sets its first one with `newPassword` alone. A new password must be strong and at most 72 bytes, the most bcrypt reads.

It answers `{message, user}` with a new login cookie. Every other session of the account ends: its next request gets `401`. The same happens when [Google login](#continue-with-google) takes over an unverified account.

Errors are `{message, code}`, and a wrong password is never a `401`:

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `CURRENT_PASSWORD_WRONG` | `currentPassword` is missing or wrong, or the password changed during the request |
| 400 | `WEAK_PASSWORD` | `newPassword` is not strong or is too long |
| 400 | `SAME_PASSWORD` | `newPassword` is the current one |
| 429 | `TOO_MANY_ATTEMPTS` | 10 wrong current passwords in 15 minutes for this account. Counts are kept in memory |

The user's own JSON (both logins, `/profile/view`, `PATCH /profile/edit` and this endpoint) has `hasPassword`, so the client knows whether to ask for the current password.

## Forgot password

`POST /password/forgot` takes `{emailId}` and, for any string, answers `200` with the same message whether or not the account exists, so it doesn't reveal who has registered. An account gets a mail at most once in 5 minutes. Google-only accounts are included and set their first password this way.

The mail links to `<FRONTEND_URL>/reset-password#token=…`; the token is after the `#`, so it isn't sent to any server by opening the page. The link is valid for 1 hour and works once. A new request replaces the old link. Changing the password, or a [Google login](#continue-with-google) taking the account over, ends it too.

The page sends `{token, newPassword}` to `POST /password/reset`, with the same password rule as [changing it](#passwords). This doesn't log in: it clears the cookie, ends every session of the account and marks the email as verified.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | | `emailId` is missing (`/password/forgot`) |
| 400 | `WEAK_PASSWORD` | `newPassword` is not strong or is too long. The link stays usable |
| 400 | `INVALID_LINK` | The token is malformed, unknown, used or expired |
| 429 | `TOO_MANY_REQUESTS` | Per IP: 10 forgot requests an hour, 30 resets in 15 minutes. Counts are kept in memory |
| 500 | `SERVER_ERROR` | Try again later |

Outside production every reset link is also printed to the console, and addresses ending in `.test` (the [dummy users](#dummy-users)) get no mail. In production the link is never printed, and without `RESEND_API_KEY` no mail goes out: an error is logged, while the answer stays the same. Set `FRONTEND_URL` there too, or the links point at `localhost`. [Resend's sender limit](#environment-variables) applies to these mails as well.

## Continue with Google

The frontend gets an ID token from Google Identity Services and posts it to `POST /auth/google` as `{credential}`. The server verifies it and answers like `/login`: the same cookie and user. No client secret or redirect is needed.

- A returning Google user is logged in, even if their Google email has changed.
- Otherwise the address must be a Gmail or Google Workspace one (`403` if not; sign up with email and password instead).
- An existing account for that inbox is linked and keeps its password. If it never verified its email, the Google user takes it over and the old password stops working.
- Without an account, one is created with no password. [`PATCH /profile/password`](#passwords) sets one.
- `409` when the account can't be linked: several accounts share the inbox, or it belongs to another Google account.

Each IP can call the endpoint 60 times per 15 minutes.

### Google Cloud setup

1. In the [Google Cloud console](https://console.cloud.google.com/), create or pick a project and fill in the OAuth consent screen if asked.
2. Under Credentials, create an OAuth client ID of type **Web application**.
3. Add the frontend's URLs as **Authorized JavaScript origins** (for local development both `http://localhost` and `http://localhost:5173`).
4. Use that client ID in the frontend and as `GOOGLE_CLIENT_ID` here.

### Frontend example

```html
<div id="google-button"></div>
<script>
  function initGoogle() {
    google.accounts.id.initialize({
      client_id: "YOUR_CLIENT_ID.apps.googleusercontent.com",
      callback: async ({ credential }) => {
        const res = await fetch("http://localhost:7777/auth/google", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ credential })
        });
        if (res.ok) console.log("Logged in", await res.json());
        else console.error(await res.text());
      }
    });
    google.accounts.id.renderButton(document.getElementById("google-button"), { text: "continue_with" });
  }
</script>
<script src="https://accounts.google.com/gsi/client" async onload="initGoogle()"></script>
```

## Scripts

| Command | Description |
| --- | --- |
| `npm start` | Run the server |
| `npm run dev` | Run with auto-reload |
| `npm run seed` | Add [dummy users](#dummy-users) to a local database |
| `npm run seed:clean` | Remove the dummy users |
| `npm run reports` | List open [reports](#block-report-and-unmatch); `-- --close <id>` closes one |
| `npm run suspend -- <username or id>` | [Suspend an account](#suspending-accounts); `--undo` lifts it, `--list` lists them |
| `npm test` | Run the tests against an in-memory MongoDB (downloads a MongoDB binary on first run) |

## Endpoints

Login sets an `httpOnly` `token` cookie, valid for 7 days. All endpoints marked "Auth" need it, and answer `401` to a [suspended account](#suspending-accounts).

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| GET | `/` | | Welcome message |
| POST | `/signup` | | `{firstName, lastName, username, emailId, password, age}`, [18 or older](#adults-only-18). Answers `{message, verificationRequired}` |
| POST | `/login` | | `{emailId, password}`. With verification on, an unverified account gets `403` `{message, code: "EMAIL_NOT_VERIFIED"}`. A [suspended](#suspending-accounts) one gets `403` `ACCOUNT_SUSPENDED` |
| GET | `/username/available?username=` | | `{available, message}` |
| GET | `/verify-email?token=` | | Page with the "Verify my email" button |
| POST | `/verify-email?token=` | | Verify the account. The link works once |
| POST | `/verify-email/resend` | | `{emailId}`. New link; the old one stops working. At most one a minute per account and 10 requests an hour per IP |
| POST | `/auth/google` | | `{credential}`. [Log in or sign up with Google](#continue-with-google). `403` `ACCOUNT_SUSPENDED` for a [suspended](#suspending-accounts) account |
| POST | `/password/forgot` | | `{emailId}`. Mail a link to [reset the password](#forgot-password) |
| POST | `/password/reset` | | `{token, newPassword}`. [Set a new password](#forgot-password) with the mailed token |
| POST | `/logout` | | Clear the cookie |
| GET | `/profile/view` | Yes | Your profile |
| PATCH | `/profile/edit` | Yes | Any of `firstName`, `lastName`, `username`, `age`, `gender`, `about`, `skills`, `photoUrl`, `isPublic`. See [adults only](#adults-only-18) for `age` |
| PATCH | `/profile/password` | Yes | `{currentPassword, newPassword}`. [Change or set the password](#passwords) |
| PUT | `/profile/photo` | Yes | The image as the raw body. [Upload a profile photo](#profile-photos) |
| DELETE | `/profile/photo` | Yes | [Remove the profile photo](#profile-photos) |
| GET | `/photos/:userId` | | A user's [uploaded photo](#profile-photos), as a JPEG |
| POST | `/request/send/:status/:toUserId` | Yes | `status`: `interested` or `ignored` |
| POST | `/request/undo` | Yes | `{userId}`. Take back your own `interested` or `ignored` from the last 5 minutes, if it wasn't answered; the person returns to your feed. Otherwise `404` `Nothing to undo`, and `400` `Invalid userId` |
| POST | `/request/review/:status/:requestId` | Yes | `status`: `accepted` or `rejected` |
| GET | `/user/requests/received` | Yes | Pending requests sent to you |
| GET | `/user/connection` | Yes | Your matches |
| DELETE | `/connections/:userId` | Yes | [Unmatch](#block-report-and-unmatch) |
| GET | `/blocks` | Yes | `{data}`: users you [blocked](#block-report-and-unmatch), newest first |
| POST | `/blocks` | Yes | `{userId}`. Block a user |
| DELETE | `/blocks/:userId` | Yes | Unblock a user |
| POST | `/reports` | Yes | `{userId, reason, details?, block?}`. [Report a user](#block-report-and-unmatch) |
| GET | `/feed?page=&limit=&q=&skills=&gender=&minAge=&maxAge=` | Yes | Users you have no request with, [best skill matches first](#feed-order) (`limit` up to 50), optionally [searched and filtered](#search-and-filters) |
| GET | `/feed/projects?limit=&before=` | Yes | [Projects](#projects) of connections and public accounts, newest first, each with its `owner` and `isConnection`. `limit` 1-50 (default 10). Pass `nextCursor` as `before` for older ones |
| GET | `/projects/mine` | Yes | Your projects |
| POST | `/projects` | Yes | Add a project |
| PATCH | `/projects/:projectId` | Yes | Change any fields of your project |
| DELETE | `/projects/:projectId` | Yes | Delete your project |
| POST | `/sprints` | Yes | `{userId, goal, durationDays, tasks: [{text, assignee}]}`, `assignee` being `me` or `partner`. Invite a connection to a [sprint](#trial-sprints) |
| GET | `/sprints?limit=&before=` | Yes | Your sprints, newest first. `limit` 1-50 (default 20). Pass `nextCursor` as `before` for older ones |
| GET | `/sprints/:id` | Yes | One of your sprints |
| POST | `/sprints/:id/accept` | Yes | Invitee only: start the sprint |
| POST | `/sprints/:id/decline` | Yes | Invitee only |
| POST | `/sprints/:id/cancel` | Yes | Inviter only, before it is answered |
| POST | `/sprints/:id/seen` | Yes | Inviter only: clear the notification about the answer |
| POST | `/sprints/:id/leave` | Yes | Leave an active sprint |
| POST | `/sprints/:id/tasks` | Yes | `{text}` (up to 200 characters). Add a task for yourself to an active sprint |
| PATCH | `/sprints/:id/tasks/:taskId` | Yes | `{done}` or `{text}`. Your own tasks only; `text` only while not done |
| DELETE | `/sprints/:id/tasks/:taskId` | Yes | Delete your own unfinished task |
| POST | `/sprints/:id/extension` | Yes | `{days}`: 1, 3 or 7. Ask for [more time](#trial-sprints) |
| POST | `/sprints/:id/extension/accept` | Yes | The other member only |
| POST | `/sprints/:id/extension/decline` | Yes | The other member only |
| DELETE | `/sprints/:id/extension` | Yes | Withdraw your waiting request |
| POST | `/sprints/:id/kudos` | Yes | `{tags}`. Give your partner [kudos](#trial-sprints) for a shipped sprint |
| POST | `/sprints/:id/check-ins` | Yes | `{text}` (up to 500 characters), once per UTC day |
| POST | `/sprints/:id/ship` | Yes | `{resultUrl?}`. Confirm it shipped; it is `shipped` once both have |
| GET | `/notifications` | Yes | `{data, total}`: the newest 10 sprint invitations, requests for more time and connection requests waiting for you, unseen answers to your invitations, and conversations with unread messages. `type` is `sprintInvitation`, `connectionRequest`, `sprintAccepted`, `sprintDeclined`, `sprintExtension` (with `days`) or `message`, and `_id` is that of the sprint or request. A `message` item is one per conversation: `_id` is the sender's user id, `count` the unread messages and `createdAt` that of the newest; the text is not included |
| GET | `/chat/unread` | Yes | `{data: [{userId, count}], total}`: unread messages from your matches, per sender and in all |
| POST | `/chat/:userId` | Yes | `{text}` (up to 2000 characters). Matches only |
| POST | `/chat/:userId/read` | Yes | `{upTo}`, a message id: mark what that user sent you, up to that message, as read. Matches only. The sender is not told |
| GET | `/chat/:userId?limit=&before=` | Yes | Messages, oldest to newest. `limit` 1-50 (default 20). Pass `nextCursor` as `before` for older ones |
