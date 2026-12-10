import { useTestWorkspace } from '@friday/test-support';
import { afterAll, describe, expect, it } from 'vitest';
import { closeBrowser, E2E, openStudio, showCanvas } from './harness.js';

/**
 * The page signs in by its one-time link and shows the project with no error (plan §10.3). This is
 * the one test that opens it as a person does for the first time: a project opens into Chat, the
 * board is one click away (docs/ONBOARDING.md, "First useful result"), and the board's tour starts
 * the first time the board shows. Every other test starts on the board with the tour finished.
 */

const ws = useTestWorkspace();
afterAll(() => closeBrowser());

describe.skipIf(!E2E)('the Studio, signed in', () => {
  it('loads, signs in by the link, opens into Chat, shows the board behind its tour, and logs no error', async () => {
    const rig = await openStudio(ws(), { view: 'chat', tour: true });
    try {
      const page = rig.page;
      // The fragment is gone from the address before anything else happens.
      await page.waitForFunction(() => !location.hash.includes('code='), null, { timeout: 15_000 });
      await page.getByText('test-project', { exact: false }).first().waitFor({ timeout: 15_000 });

      // A fresh project opens into Chat: a reply box that starts on Ask, and no board, dock or tour.
      await expect
        .poll(() => page.locator('button.sh-view-chat').getAttribute('aria-current'), { timeout: 15_000 })
        .toBe('page');
      const composer = page.locator('.ch-composer');
      await composer.locator('.ch-input').waitFor({ state: 'visible', timeout: 15_000 });
      expect(await composer.locator('.ch-mode[aria-pressed="true"]').textContent()).toBe('Ask');
      expect(await composer.locator('.ch-send').isDisabled()).toBe(true);
      expect(await page.locator('.dk-dock').isVisible()).toBe(false);
      expect(await page.locator('.tour-spotlight').isVisible()).toBe(false);
      await rig.shot('smoke-chat');

      // The board is one click away. Shown for the first time, its tour covers it until skipped.
      await showCanvas(page);
      const skip = page.getByRole('button', { name: 'Skip tour' });
      await skip.waitFor({ timeout: 15_000 });
      await rig.shot('smoke-tour');
      await skip.click();
      await page.locator('.tour-spotlight').waitFor({ state: 'hidden', timeout: 5000 });
      // Nothing covers the board now: a click lands on the dock (Playwright checks the hit target).
      await page.locator('.dk-dock').getByRole('button', { name: 'New goal' }).click({ timeout: 5000 });
      await page.locator('.sh-modal', { hasText: 'New goal' }).waitFor({ timeout: 5000 });
      await page.keyboard.press('Escape');
      await rig.shot('smoke-board');
      expect(rig.problems).toEqual([]);
      // The session token is in this tab's sessionStorage only, and nowhere in localStorage.
      const stored = await page.evaluate(() => ({
        local: JSON.stringify(localStorage),
        session: Object.keys(sessionStorage),
      }));
      expect(stored.local).not.toMatch(/token/i);
    } finally {
      await rig.close();
    }
  });
});
