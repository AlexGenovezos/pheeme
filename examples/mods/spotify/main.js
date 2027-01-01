let track = null;
let status = "Connect Spotify in this mod’s settings.";
let refreshing = null;

async function render() {
  const playing =
    track && `${track.name} — ${track.artists.map((artist) => artist.name).join(", ")}`;
  await pheeme.render("settings", [
    {
      type: "text",
      text: "Connect your Spotify account below, then open the Spotify panel or use its command to save a track.",
    },
  ]);
  await pheeme.render("panel", [
    { type: "text", text: playing ?? "No track" },
    { type: "text", text: status },
    { type: "button", id: "refresh", label: "Refresh track" },
    { type: "button", id: "heart", label: "♡ Save track", disabled: !track },
  ]);
  await pheeme.render("compact", [
    { type: "text", text: playing ?? status },
    { type: "button", id: "heart", label: "♡ Save track", disabled: !track },
  ]);
}

/** One refresh at a time: a call during one waits for it. */
function refresh() {
  refreshing ??= readTrack().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function readTrack() {
  try {
    if (!(await pheeme.connections.status("spotify")).connected) {
      track = null;
      status = "Connect Spotify in this mod’s settings.";
    } else {
      const response = await pheeme.http.request({
        url: "https://api.spotify.com/v1/me/player/currently-playing",
        connection: "spotify",
      });
      if (response.status === 204) {
        track = null;
        status = "Nothing is playing.";
      } else if (response.status === 200) {
        const playing = JSON.parse(response.body);
        track = playing.currently_playing_type === "track" ? playing.item : null;
        status = track ? "Ready to save." : "Play a music track in Spotify.";
      } else {
        track = null;
        status = `Spotify returned ${response.status}. Check your account’s API access.`;
      }
    }
  } catch {
    track = null;
    status = "Couldn’t reach Spotify. Check your connection or reconnect in Settings.";
  }
  await render();
}

pheeme.on("refresh", refresh);
pheeme.on("heart", async () => {
  // Refresh first so a palette action saves the track currently playing.
  await refresh();
  if (!track) return;
  try {
    const response = await pheeme.http.request({
      url: `https://api.spotify.com/v1/me/library?uris=${encodeURIComponent(track.uri || `spotify:track:${track.id}`)}`,
      method: "PUT",
      connection: "spotify",
    });
    status =
      response.status >= 200 && response.status < 300
        ? "♥ Saved to your Spotify library."
        : `Couldn’t save this track (${response.status}).`;
  } catch {
    status = "Couldn’t save the track. Try again.";
  }
  await render();
});
pheeme.every(15000, refresh);
refresh();
