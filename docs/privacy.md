# Privacy

What personal data a Regolith stack keeps, where it goes, and how to remove it. It is written for the organization that
runs the stack, which decides why and how that data is used (in GDPR terms, the controller). It is a description of the
software, not legal advice.

## Earthal Labs receives nothing

A self-hosted stack runs entirely in your AWS account. It sends no telemetry, usage data or error reports to Earthal
Labs, and nothing in it calls an Earthal Labs address. The only things it fetches from outside AWS are listed under
[Outside services](#outside-services) below.

## What the stack keeps

| Data                                                                                                                      | Where                                                     | Kept                                                       |
| ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------- |
| Each member's sign-in id, email, display name, picture address, role, status, groups, when they joined and last signed in | Portal table (DynamoDB)                                   | Until the member is removed or deletes their account       |
| Activity: who did what to which member, group or item, and when (names as they were then)                                 | Portal table (latest 300) and activity archive            | Until the stack is deleted, or `ActivityRetentionDays`     |
| With Cognito sign-in: email, name, password (as a hash), authenticator secret if two-step sign-in is on                   | The stack's Cognito user pool                             | Until the user is deleted, or the stack is                 |
| Files uploaded through Add Data, and each job's status                                                                    | Work bucket                                               | Uploads 3 days, job records 30 days                        |
| The uploader's display name and picture, as the dataset's publisher                                                       | The dataset's `collection.json` in the **public** catalog | As long as the dataset; their email is never written there |
| Errors and Delete site requests (with the member's sign-in id)                                                            | CloudWatch Logs                                           | 30 days                                                    |

Not kept: visitors' IP addresses or page views. CloudFront and API Gateway access logs are off, and there are no
analytics. If you turn access logs on in your account, they hold IP addresses and are yours to disclose.

**Public by design**: the names and pictures of the members who own items are readable without sign-in, so item pages
can say who owns them. Email addresses are only shown to signed-in members who may see the member list.

## In the visitor's browser

| What                                                                     | Where                                            | Why                                     |
| ------------------------------------------------------------------------ | ------------------------------------------------ | --------------------------------------- |
| Sign-in tokens                                                           | Session storage                                  | Sign-in; gone when the tab closes       |
| The site's name, icon and home page title, and recently drawn thumbnails | Local storage                                    | So pages draw quickly on the next visit |
| Saved map views, if the site turns Bookmarks on                          | Local storage                                    | The visitor's own bookmarks             |
| The organization's banner, and which banner the visitor closed           | Local storage                                    | So a closed banner stays closed         |
| The Cognito sign-in page's session                                       | A cookie on the sign-in page's own address (AWS) | Staying signed in across pages          |

The viewer sets no advertising or tracking cookies. Everything above is needed for the site to work, which is why the
stack shows no cookie banner; whether your jurisdiction needs one is your call.

## Outside services

The viewer's pages load some things from services that aren't in your AWS account. Each one sees the visitor's IP
address and what is in the request.

| Service                               | When                                                            | What it sees                             |
| ------------------------------------- | --------------------------------------------------------------- | ---------------------------------------- |
| OpenFreeMap (`tiles.openfreemap.org`) | Any map with the default basemaps                               | The area of the map being viewed         |
| Hosts of data a catalog links to      | A dataset whose files live elsewhere                            | Which files are read                     |
| Picture addresses                     | Members' pictures and publisher logos set to an outside address | That the picture was shown               |
| Your sign-in provider                 | Signing in                                                      | The sign-in (Cognito is in your account) |

Add Data's worker also fetches the URLs a member gives it, from AWS.

The basemaps are regolith-ui's defaults (OpenFreeMap, built on OpenStreetMap). A site that can't use them adds its own
on Organization > Site > Maps and switches the online ones off there: maps then ask no outside service for tiles
([organization.md](organization.md)).

## Removing someone

- **A member deletes their own account** from the Account page. Regolith removes their membership, group
  memberships and access tokens and, with Cognito, their user in the pool. It refuses while they are the last administrator or still own
  items or groups, so an administrator moves those first.
- **An administrator removes a member** from Organization > Members, with the same result: their membership and
  access tokens go, and with Cognito their user in the pool (or their unused invitation's) is deleted. Their owned items and groups
  must be moved first.
- **What stays**: activity events keep the name the person had at the time, in the activity archive until
  `ActivityRetentionDays` passes (by default, until the stack is deleted).
  Datasets they published keep their name as publisher in the catalog until an administrator edits or deletes the
  dataset. Their user id may remain in Delete site log lines for up to 30 days.
- **Everything at once**: deleting the stack deletes the user pool, the portal table, the activity archive, the work bucket and the logs.
  The catalog bucket stays unless `CatalogOnDelete=Delete`.

## Requests for a copy

An administrator can read a member's details on Organization > Members, and the raw record from the portal table in
the AWS console. There is no one-click export yet.

## Hosted and managed plans

When Earthal Labs runs a stack for you, the stack is the same software and keeps the same data, in an AWS account
Earthal Labs operates for you. What Earthal Labs may do with it is set by your agreement for that plan, not by this
document.
