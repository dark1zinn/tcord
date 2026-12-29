/** Open a web address with whatever the desktop uses. Rejects when that is not possible. */
export async function openUrl(url: string): Promise<void> {
  // Links come from other people: nothing but web pages is started.
  if (!/^https?:\/\//i.test(url)) throw new Error(url);
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const child = Bun.spawn([opener, url], { stdio: ["ignore", "ignore", "ignore"] });
  child.unref();
  // Some openers stay as long as the browser does.
  const code = await Promise.race([child.exited, Bun.sleep(2000).then(() => 0)]);
  if (code !== 0) throw new Error(`${opener}: ${code}`);
}
