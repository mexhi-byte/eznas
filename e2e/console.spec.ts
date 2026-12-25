import { expect, test, type Page, type Route } from "@playwright/test";

/**
 * The first ten minutes, in a browser, against the mock.
 *
 * Sign in, be met by the setup wizard, point it at the mock, paste the key,
 * see the Home page with numbers on it. This is the test 0.5.0 did not have:
 * three features shipped with routes and no way to reach them, and every
 * unit test was green. Serial, because the second half depends on the
 * server the first half added.
 */

const MOCK = "ws://127.0.0.1:18443";
const shots = process.env.SCREENSHOTS === "1";

test.describe.configure({ mode: "serial" });

async function signIn(page: Page, username = "admin", password = "e2e-password-1") {
  await page.goto("/");
  // By label: the fields have real ones now, and a test that finds them the
  // way a screen reader does notices if they go missing again.
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

/** A write, made the way the page makes them, answering with its status. */
const tryWrite = (page: Page, method: string, path: string, body?: unknown) =>
  page.evaluate(
    async ([m, p, b]) => {
      const res = await fetch(p as string, {
        method: m as string,
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: b === undefined ? undefined : JSON.stringify(b),
      });
      return res.status;
    },
    [method, path, body] as const,
  );

test("a new console walks through setup to a working Home page", async ({ page }) => {
  await signIn(page);

  await expect(page.getByRole("heading", { name: "Where is your TrueNAS?" })).toBeVisible();
  await page.getByPlaceholder("192.168.1.10").fill(MOCK);
  await page.getByRole("button", { name: "Next" }).click();

  // The mock speaks plain ws, so there is no certificate to pin. The wizard
  // says so and offers the way on.
  await expect(page.getByRole("heading", { name: "Trust its certificate" })).toBeVisible();
  await page.getByRole("button", { name: "Continue without pinning" }).click();

  await expect(page.getByRole("heading", { name: "An API key" })).toBeVisible();
  await page.getByPlaceholder("1-…").fill("1-mock");
  await page.getByRole("button", { name: "Test" }).click();
  await expect(page.getByText(/Reached demo-nas running TrueNAS/)).toBeVisible();
  await page.getByRole("button", { name: "Next" }).click();

  await expect(page.getByRole("heading", { name: "Moving and deleting files" })).toBeVisible();
  await page.getByRole("button", { name: "Skip for now" }).click();

  await expect(page.getByRole("heading", { name: "Ready" })).toBeVisible();
  await page.getByRole("button", { name: "Open the console" }).click();

  // Home, with the mock's numbers on it.
  await expect(page.getByRole("button", { name: "demo-nas" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("tank", { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/Everything is healthy/)).toBeVisible();
});

test("every page renders against the mock", async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole("button", { name: "demo-nas" })).toBeVisible({ timeout: 15_000 });
  // Long enough for the sparklines to have a few points.
  await page.waitForTimeout(shots ? 4000 : 500);
  if (shots) await page.screenshot({ path: "docs/screenshots/home.png" });

  await page.goto("/#/drives");
  await expect(page.getByRole("heading", { name: "Drive array map" })).toBeVisible();
  await expect(page.getByText("sdc", { exact: true })).toBeVisible();
  if (shots) await page.screenshot({ path: "docs/screenshots/drives.png" });

  await page.goto("/#/files");
  await expect(page.getByRole("heading", { name: "My files" })).toBeVisible();
  await page.getByText("tank", { exact: true }).click();
  await page.getByText("media", { exact: true }).click();
  await expect(page.getByText("library-index.json")).toBeVisible();
  if (shots) await page.screenshot({ path: "docs/screenshots/files.png" });

  await page.goto("/#/apps");
  await expect(page.getByRole("heading", { name: "Apps" })).toBeVisible();
  await expect(page.getByText("nextcloud", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Logs" }).first()).toBeVisible();
  if (shots) await page.screenshot({ path: "docs/screenshots/apps.png" });

  await page.goto("/#/people");
  await page.getByRole("button", { name: "Groups" }).click();
  await expect(page.getByText("family", { exact: true })).toBeVisible();
  if (shots) await page.screenshot({ path: "docs/screenshots/groups.png" });

  await page.goto("/#/home");
  await page.getByRole("button", { name: /Set up this NAS/ }).click();
  await expect(page.getByRole("heading", { name: "Set up this NAS" })).toBeVisible();
  // The mock has one spare drive, so the only layout is a stripe, said plainly.
  await expect(page.getByText(/loses everything/)).toBeVisible();
  if (shots) await page.screenshot({ path: "docs/screenshots/setup.png" });
  await page.getByRole("button", { name: "Cancel" }).click();

  await page.goto("/#/safety");
  await expect(page.getByRole("heading", { name: "Backups and checks" })).toBeVisible();
  await expect(page.getByText("Family photos to Backblaze")).toBeVisible();
  await expect(page.getByText("tank/private")).toBeVisible();
  if (shots) await page.screenshot({ path: "docs/screenshots/safety.png" });

  await page.goto("/#/sharing");
  await expect(page.getByText("Family", { exact: true })).toBeVisible();
  if (shots) await page.screenshot({ path: "docs/screenshots/shares.png" });
});

test("a NAS that stops answering is said to be, with a way to ask again", async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole("button", { name: "demo-nas" })).toBeVisible({ timeout: 15_000 });

  // What the console says while the NAS is off: its health check reports it,
  // and everything asked of the NAS comes back a 502 with the reason.
  const reason = "the NAS is not reachable";
  const health = (route: Route) => route.fulfill({ status: 200, json: { connected: false, error: reason } });
  const gone = (route: Route) => route.fulfill({ status: 502, json: { error: reason } });
  await page.route("**/api/health*", health);
  await page.route("**/api/safety*", gone);
  await page.route("**/api/datasets*", gone);

  await page.goto("/#/safety");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Backups and checks" })).toBeVisible();

  // The page: not empty, but saying why, with something to press.
  const state = page.getByRole("alert").filter({ hasText: "The NAS is not answering" });
  await expect(state).toBeVisible();
  await expect(state).toContainText(reason);
  await expect(state.getByRole("button", { name: "Retry" })).toBeVisible();

  // The shell, on every page.
  const banner = page.getByRole("status").filter({ hasText: "The NAS is not answering" });
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(reason);

  // Retry while it is still off asks again and says the same thing.
  await state.getByRole("button", { name: "Retry" }).click();
  await expect(state.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(page.getByText("Scrubs", { exact: true })).toHaveCount(0);

  // The NAS comes back. One press, and both the banner and the empty state
  // give way to the page.
  await page.unroute("**/api/health*", health);
  await page.unroute("**/api/safety*", gone);
  await page.unroute("**/api/datasets*", gone);
  await banner.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText("Scrubs", { exact: true })).toBeVisible();
  await expect(banner).toHaveCount(0);
  await expect(state).toHaveCount(0);
});

test("a destructive action waits for the name, typed", async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole("button", { name: "demo-nas" })).toBeVisible({ timeout: 15_000 });

  await page.goto("/#/settings");
  await page.getByRole("button", { name: "Restart the NAS…" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Restart the NAS" })).toBeVisible();
  const go = dialog.getByRole("button", { name: "Restart", exact: true });

  // Nothing typed, and the wrong thing typed: neither is a yes.
  await expect(go).toBeDisabled();
  await dialog.getByRole("textbox").fill("demo");
  await expect(go).toBeDisabled();

  // The server holds the same line the dialog does.
  expect(
    await tryWrite(page, "POST", "/api/system/power", { action: "reboot", confirm: "demo" }),
  ).toBeGreaterThanOrEqual(400);

  // Escape closes the dialog, and only the dialog.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();

  await page.getByRole("button", { name: "Restart the NAS…" }).click();
  await dialog.getByRole("textbox").fill("demo-nas");
  await expect(go).toBeEnabled();
  await go.click();
  await expect(page.getByText(/demo-nas is restarting/)).toBeVisible();
});

test("a viewer is shown nothing they would be refused", async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole("button", { name: "demo-nas" })).toBeVisible({ timeout: 15_000 });

  // Made through the page's own form, role chosen on purpose.
  await page.goto("/#/settings");
  await page.getByRole("tab", { name: "Console users" }).click();
  await page.getByRole("button", { name: "Add someone" }).click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Username").fill("guest");
  await form.getByLabel("Password").fill("viewer-password-1");
  await form.getByLabel("Can do").selectOption("viewer");
  await form.getByRole("button", { name: "Create" }).click();
  await expect(page.getByRole("cell", { name: "guest" })).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();

  await signIn(page, "guest", "viewer-password-1");
  await expect(page.getByText("view only")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("demo-nas").first()).toBeVisible();

  // Home: read, but none of the ways to change anything.
  await expect(page.getByText("tank", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: /Create a share/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Set up this NAS/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Check the drives/ })).toHaveCount(0);

  // Settings: the servers can be seen and none of them touched.
  await page.goto("/#/settings");
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add a server" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Restart the NAS…" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Notifications" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Activity" })).toHaveCount(0);

  // And the server refuses what the page no longer offers.
  expect(await tryWrite(page, "POST", "/api/pools/tank/scrub")).toBe(403);
  expect(await tryWrite(page, "POST", "/api/system/power", { action: "reboot", confirm: "demo-nas" })).toBe(403);
  expect(await tryWrite(page, "DELETE", "/api/events")).toBe(403);
  const backup = await page.evaluate(async () => (await fetch("/api/console/export")).status);
  expect(backup).toBe(403);
});
