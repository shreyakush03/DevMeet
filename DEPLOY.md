# Put DevMeet online with Render

One free Render service runs everything: the backend also serves the website, so both share one
address. [`render.yaml`](render.yaml) holds the setup.

## 1. Create the database

1. Sign in at [mongodb.com/atlas](https://www.mongodb.com/atlas) and create a free cluster, in Singapore if offered.
2. Under **Database Access**, add a user with a **new** generated password. Delete any old user whose password was ever in the repository.
3. Under **Network Access**, allow `0.0.0.0/0`. A free Render service has no fixed address of its own, so the password is what protects the database: make it long.
4. Click **Connect > Drivers**, copy the address, fill in the password, and add `devTinder` before the `?`:

   `mongodb+srv://USER:PASSWORD@CLUSTER.mongodb.net/devTinder?retryWrites=true&w=majority`

## 2. Create the service

1. Sign in at [render.com](https://render.com) with GitHub.
2. Choose **New > Blueprint** and pick the backend repository. Render reads `render.yaml` from `main`.
3. Fill in what it asks for:

   | Setting | Value |
   | --- | --- |
   | `DB_CONNECTION_STRING` | The address from step 1 |
   | `GOOGLE_CLIENT_ID` | Your Google client ID, or a single `-` if you add Google login later |

4. Apply it and wait for the first build. `JWT_SECRET` is generated for you.
5. Open the address that Render shows, such as `https://devmeet.onrender.com`.

## 3. Google login

In [Google Cloud Console](https://console.cloud.google.com/), open the OAuth client and add the site's
exact address under **Authorized JavaScript origins**. After changing `GOOGLE_CLIENT_ID` on Render,
deploy again, because the website is built with it.

## 4. Check it

- Sign up, refresh the page, and log out and in again.
- Open a second account in a private window, connect the two and chat.
- Upload a photo.
- Sign up from a phone on mobile data too. If it says there were too many signups although there
  were few, `TRUST_PROXY` needs another value: visitors are being counted as one.

## Good to know

- **A free service sleeps** after 15 minutes without visitors. The next visit takes about a minute.
- **Updating the backend:** a push to `main` deploys by itself.
- **Updating the website:** after a push to the frontend's `main`, click **Manual Deploy** on Render.
- **Password reset** needs `RESEND_API_KEY` and `EMAIL_FROM`, on a domain verified in Resend. Without them nobody can reset a forgotten password.
- **Email verification** is off. With the two settings above, `REQUIRE_EMAIL_VERIFICATION=true` turns it on.
- **Reports and suspending** run from your computer: set `DB_CONNECTION_STRING` to the online database for that one command.
- **Keep one instance.** Who is online, and the limits on signups and logins, are kept in memory.
- Never run `npm run seed` for the online database. It refuses anyway.
