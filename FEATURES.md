# Features

Status of every DevTinder (DevMeet) feature, across the backend and the frontend. Update it in the same commit as the feature.

## Built

| Feature | Backend | Frontend |
| --- | --- | --- |
| Signup, login and logout | Done | Done |
| Unique usernames | Done | Done |
| One account per email inbox | Done | Done |
| Google login | Done | Done. Each site address must be allowed in Google Cloud |
| View and edit profile | Done | Done |
| Developer feed | Done | Done |
| Interested / Ignore | Done | Done |
| Accept / reject requests | Done | Done |
| Connections list | Done | Done |
| Projects and project feed | Done | Done |
| Trial sprints and track records | Done | Done |
| Notifications | Done | Done |
| Chat between matches | Done | In progress |
| Change password | Done | To do |
| Email verification | On hold (`REQUIRE_EMAIL_VERIFICATION`) | On hold. Its pages expect different endpoints than the backend has |

For development: `npm run seed` adds dummy users, `npm run seed:clean` removes them.

## Next

1. Chat page
2. Live chat: instant messages, online status, unread counts
3. Change password page and forgot password
4. Search and filters by skill, age and gender
5. Block, report and unmatch
6. Photo upload
7. Better matching: similar skills first

## Before launch

- Email verification switched on, with both sides matching
- Account deletion
- An online database, and the settings in `.env.example` on the host
