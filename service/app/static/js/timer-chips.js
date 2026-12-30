// Floating timer chips (FoodAssistant-kfda, successor to the timer window of
// FoodAssistant-8uqy).
//
// One small overlay chip per running server-side timer (GET /timers), shown on
// every page so a countdown started anywhere in the house stays visible while
// browsing. Tapping a chip opens the full Timers page. The chips only appear
// while at least one timer is running and disappear when none remain.
//
// Visibility is resolved server-side (the timer_chips setting: on / off / auto,
// where auto hides the chips at large or extra-large interface scale) and
// arrives as data-chips-hidden on the container. A hidden device exits here
// before starting any polling, so it costs nothing.
//
// Two clocks, like the server: we POLL /timers every few seconds to learn which
// timers exist and to pick up new/cancelled ones, but between polls we TICK each
// visible countdown locally once a second from deadline_epoch minus the
// browser's own clock (Date.now()). That keeps the mm:ss display smooth without
// hammering the server, and matches the server's shareable-countdown contract:
// remaining = deadline_epoch - now, clamped at zero, expired once it hits zero.
// A hidden tab skips the network trip (visibilitychange resyncs on return).
(function () {
  var POLL_MS = 5000;   // how often we re-ask the server which timers exist (chips tick locally between polls)
  var TICK_MS = 1000;   // how often we redraw the local countdowns

  function start() {
    var wrap = document.getElementById('timerChips');
    var chipsHidden = !wrap || wrap.getAttribute('data-chips-hidden') === '1';
    var hasBadge = !!document.querySelector('[data-timers-nav-badge]');
    if (chipsHidden && !hasBadge) return;
    // The Timers page draws every timer full-size with its own poll (and
    // updates the navbar badge itself); floating chips there were pure
    // duplication, doubling GET /timers on an idle kiosk (FoodAssistant-7dt9).
    if (document.getElementById('timersGrid')) return;

    var rows = [];

    // Audible timer chime (FoodAssistant-soj1): delegates to PR.timerAudio so
    // the AudioContext stays gesture-unlocked and repeats until dismissed
    // (or stays silent when Quiet mode is enabled).
    function syncAudio(expiredIds) {
      if (!chipsHidden && window.PR && window.PR.timerAudio) {
        window.PR.timerAudio.syncExpired(expiredIds, 'chips');
      }
    }

    function syncBadge(totalCount, expiredCount) {
      if (window.PR && window.PR.updateTimersNavBadge) {
        window.PR.updateTimersNavBadge(totalCount, expiredCount);
      }
    }

    function fmt(remaining) {
      var total = Math.max(0, Math.floor(remaining));
      var m = Math.floor(total / 60);
      var s = total % 60;
      return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
    }

    // Compute remaining from the absolute epoch deadline and the browser clock,
    // falling back to the server-provided remaining_seconds if no deadline.
    function remainingOf(t) {
      if (typeof t.deadline_epoch === 'number') {
        return t.deadline_epoch - (Date.now() / 1000);
      }
      var rs = (typeof t.remaining_seconds === 'number') ? t.remaining_seconds
             : (typeof t.seconds === 'number') ? t.seconds : 0;
      return rs;
    }

    function render() {
      // On the demo a finished timer stops showing after a minute, since
      // nobody there can dismiss it (lib/demo-timers.js).
      var timers = window.PRDemoTimers ? window.PRDemoTimers.visible(rows) : rows;
      if (!timers.length) {
        if (!chipsHidden) {
          wrap.classList.add('d-none');
          wrap.innerHTML = '';
        }
        syncBadge(0, 0);
        syncAudio([]);
        return;
      }
      if (!chipsHidden) {
        wrap.classList.remove('d-none');
        wrap.innerHTML = '';
      }
      var expiredIds = [];
      var ta = window.PR && window.PR.timerAudio;
      for (var i = 0; i < timers.length; i++) {
        var t = timers[i];
        var remaining = remainingOf(t);
        var expired = !!t.expired || remaining <= 0;

        if (expired) {
          expiredIds.push(String(t.id != null ? t.id : t.label));
        }

        if (chipsHidden) continue;

        // <base href> makes 'ui/timers' resolve on every page, ingress included.
        var chip = document.createElement('a');
        chip.className = 'timer-chip' + (expired ? ' timer-chip-expired' : '');
        chip.href = 'ui/timers';
        chip.title = expired ? 'Timer done — click to open timers' : 'Open timers';

        var label = document.createElement('span');
        label.className = 'timer-chip-label';
        label.textContent = t.label || ('Timer ' + (t.id != null ? t.id : (i + 1)));

        var clock = document.createElement('span');
        clock.className = 'timer-chip-clock';
        clock.textContent = expired ? 'done' : fmt(remaining);

        chip.appendChild(label);
        chip.appendChild(clock);

        var audioBlocked = !!(expired && ta && !(ta.isQuiet && ta.isQuiet()) &&
          ta.isBlocked && ta.isBlocked());
        if (audioBlocked) {
          var mutedIcon = document.createElement('i');
          mutedIcon.className = 'bi bi-volume-mute-fill';
          mutedIcon.title = 'Alarm sound blocked — tap anywhere to enable';
          chip.appendChild(mutedIcon);
        }

        wrap.appendChild(chip);
      }
      syncBadge(timers.length, expiredIds.length);
      syncAudio(expiredIds);
    }

    // Fold a fresh timer list into the chips: only running/expired timers show.
    // Shared by the consolidated-poll subscription and the legacy fetch below.
    function applyRows(list) {
      list = Array.isArray(list) ? list : [];
      // Only display running timers; an expired one is shown highlighted until
      // the server drops it, but a cancelled timer just disappears.
      rows = list.filter(function (t) { return t && (t.running || t.expired); });
      render();
    }

    // PR.poller keeps a slow answer from stacking requests and drops the
    // request when the page is left.
    var poll = PR.poller(function (signal) {
      // A hidden tab skips the network trip; the local render tick keeps the
      // visible countdowns correct from deadline_epoch, and the chime still
      // fires on time because expiry is computed locally too.
      if (document.hidden) return;
      return fetch('timers', { cache: 'no-store', headers: { 'Accept': 'application/json' }, signal: signal })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) { applyRows(data && data.timers); })
        .catch(function () { /* empty or unreachable: leave last state */ });
    });

    setInterval(render, TICK_MS);  // smooth local countdown between polls (local only)
    if (!chipsHidden && window.PR && window.PR.timerAudio && window.PR.timerAudio.onStateChange) {
      window.PR.timerAudio.onStateChange(function () { if (rows.length) render(); });
    }

    // Prefer the consolidated kiosk poll (one request feeds every surface);
    // fall back to the dedicated /timers poll on a page or cached copy without
    // the shared loop.
    if (window.PRKioskStatus) {
      window.PRKioskStatus.subscribe(function (s) {
        if (s && s.timers && Array.isArray(s.timers.timers)) applyRows(s.timers.timers);
      }, { interval: POLL_MS });
    } else {
      poll();
      setInterval(poll, POLL_MS);
      // Coming back to the tab resyncs right away instead of waiting a cycle.
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden) poll();
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
