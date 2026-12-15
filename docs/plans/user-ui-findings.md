# User UI: behaviour found while characterising

Odd behaviour and likely bugs found in `apps/user-ui/src/App.tsx` during the
hexagonal refactor. Each item is pinned by a characterisation test, so the
refactor keeps it. Fix each one in a separate change, and update its pinned
test on purpose in that change.

## identity (phase 1)

| # | What happens | What one would expect | Pinned by |
|---|---|---|---|
| I-1 | A failed login shows the raw response body, for example `{"error":"Invalid credentials"}`. `apiFetch` throws the body text, and `handleLogin` shows `error.message`. | The message only: "Invalid credentials". | `identity > 2. login > shows the raw server response body when login fails (pinned)` |
| I-2 | A failed password update shows the raw response body in the same way. | The message only. | `identity > 3. forced password change > shows the server response body and stays on the form when the update fails` |
| I-3 | After a failed login, the typed password stays in the field. | Debatable. Many login forms clear it. | `identity > 2. login > keeps the typed username and password after a failed login (pinned)` |
| I-4 | During a login request, the login form is replaced by the full "Loading OrgOps..." screen (`authLoading && !authenticated`). The button label "Signing in..." is never visible. | The form stays, and the button shows "Signing in...". | Not pinned: the window is a single network round trip, so it is not stable to observe through MSW. |
| I-5 | The password-change handler's messages "New password must be at least 8 characters." and "New password and confirmation do not match." cannot be reached. The Update password button is disabled in the same cases, and a form with a disabled submit button does not submit on Enter. | Either show the messages as hints while the user types, or remove the dead branches. | `identity > 3. forced password change > disables Update password when the confirmation does not match` (checks that the message is absent) |
| I-6 | The username field starts as "admin" when there is no session. | An empty field, or the last username used. | `identity > 1. loading and login screens > shows the login screen with the username 'admin' when there is no session` |
