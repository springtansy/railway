(() => {
  /* ==========================================================================
     1. CONFIGURATION & STATE
     ========================================================================== */
  const CONFIG = {
    API_BASE: "https://rata.digitraffic.fi/api/v1",
    HEADERS: { "Digitraffic-User": "GitHubPagesRailTracker/1.0" },
    POLL_MS: 20000
  };

  const state = {
    view: "station",            // "station" | "journey"
    station: "HKI",             // Short code
    stopFilter: "stopping",     // "stopping" | "nonstopping" | "all"
    timeFormat: "hhmm",         // "hhmm" | "hhmmss"
    roundSeconds: 1,            // 1 | 5 | 15 | 30
    trainNumber: "",
    departureDate: todayHelsinki(),
    stationsMap: new Map(),     // shortCode -> stationName
    stationsReverse: new Map(), // lowercase name/code -> shortCode
    consistCache: new Map(),    // "YYYY-MM-DD/num" -> consist data | null
    pollTimer: null
  };

  /* ==========================================================================
     2. DATE, TIME & STRING HELPERS
     ========================================================================== */
  function todayHelsinki() {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Helsinki",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(new Date());
  }

  function formatTime(isoString, formatMode = state.timeFormat, roundSec = state.roundSeconds) {
    if (!isoString) return "—";
    const rawMs = Date.parse(isoString);
    if (Number.isNaN(rawMs)) return "—";

    const stepMs = roundSec * 1000;
    const roundedMs = Math.round(rawMs / stepMs) * stepMs;
    const d = new Date(roundedMs);

    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Helsinki",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false
    }).formatToParts(d);

    const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
    return formatMode === "hhmmss"
      ? `${map.hour}:${map.minute}:${map.second}`
      : `${map.hour}:${map.minute}`;
  }

  function formatDiff(schedIso, liveIso) {
    if (!schedIso || !liveIso) return "";
    const diffSec = Math.round((Date.parse(liveIso) - Date.parse(schedIso)) / 1000);
    if (Math.abs(diffSec) < 30 && state.timeFormat === "hhmm") {
      return `<span class="delay-ontime">on time</span>`;
    }
    if (diffSec === 0) return `<span class="delay-ontime">0s</span>`;

    const sign = diffSec > 0 ? "+" : "-";
    const abs = Math.abs(diffSec);
    const label = abs >= 60
      ? `${sign}${Math.floor(abs / 60)}m${abs % 60 ? ` ${abs % 60}s` : ""}`
      : `${sign}${abs}s`;

    return diffSec > 0
      ? `<span class="delay-late">${label}</span>`
      : `<span class="delay-early">${label}</span>`;
  }

  function stationName(code) {
    return state.stationsMap.get(code) || code;
  }

  function trainDisplayName(train) {
    return train.commuterLineID
      ? `${train.commuterLineID} (${train.trainType} ${train.trainNumber})`
      : `${train.trainType} ${train.trainNumber}`;
  }

  /**
   * Renders a clickable link to open any station's board (e.g., Ainola, Kytömaa, Kerava)
   */
  function stationLinkHTML(code, showCode = false) {
    if (!code) return "—";
    const name = stationName(code);
    const href = `#view=station&station=${encodeURIComponent(code)}`;
    const codeTag = showCode
      ? ` <span class="mono" style="color:var(--muted); font-size:0.8rem;">(${code})</span>`
      : "";
    return `<a href="${href}" class="station-link" data-station="${code}" title="Open ${name} (${code}) station board">${name}</a>${codeTag}`;
  }

  /**
   * Renders a clickable link to open a single train journey
   */
  function trainLinkHTML(train) {
    const href = `#view=journey&train=${encodeURIComponent(train.trainNumber)}&date=${encodeURIComponent(train.departureDate)}`;
    return `<a href="${href}" class="train-link" data-date="${train.departureDate}" data-num="${train.trainNumber}" title="Inspect train journey">${trainDisplayName(train)}</a>`;
  }

  /* ==========================================================================
     3. DIGITRAFFIC API CLIENT
     ========================================================================== */
  const api = {
    async fetchStations() {
      const res = await fetch(`${CONFIG.API_BASE}/metadata/stations`, { headers: CONFIG.HEADERS });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },

    async fetchStationTrains(stationCode, includeNonStopping) {
      const url = `${CONFIG.API_BASE}/live-trains/station/${encodeURIComponent(stationCode)}`
        + `?arrived_trains=0&departed_trains=0&arriving_trains=25&departing_trains=25`
        + `&include_nonstopping=${includeNonStopping}`;
      const res = await fetch(url, { headers: CONFIG.HEADERS });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },

    async fetchTrain(departureDate, trainNumber) {
      const url = `${CONFIG.API_BASE}/trains/${encodeURIComponent(departureDate)}/${encodeURIComponent(trainNumber)}`;
      const res = await fetch(url, { headers: CONFIG.HEADERS });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },

    async fetchConsist(departureDate, trainNumber) {
      const key = `${departureDate}/${trainNumber}`;
      if (state.consistCache.has(key)) return state.consistCache.get(key);
      try {
        const url = `${CONFIG.API_BASE}/compositions/${encodeURIComponent(departureDate)}/${encodeURIComponent(trainNumber)}`;
        const res = await fetch(url, { headers: CONFIG.HEADERS });
        if (!res.ok) {
          state.consistCache.set(key, null);
          return null;
        }
        const data = await res.json();
        const valid = data && data.journeySections && data.journeySections.length ? data : null;
        state.consistCache.set(key, valid);
        return valid;
      } catch {
        state.consistCache.set(key, null);
        return null;
      }
    }
  };

  /* ==========================================================================
     4. SHARED COMPONENT RENDERERS
     ========================================================================== */
  function renderConsistHTML(consist, stationCodeFilter = null) {
    if (!consist || !consist.journeySections || !consist.journeySections.length) {
      return `<span style="color:var(--muted); font-size:0.8rem;">No consist data</span>`;
    }

    let section = consist.journeySections[0];
    if (stationCodeFilter) {
      const match = consist.journeySections.find(s =>
        s.beginTimeTableRow?.stationShortCode === stationCodeFilter ||
        s.endTimeTableRow?.stationShortCode === stationCodeFilter
      );
      if (match) section = match;
    }

    const locos = (section.locomotives || [])
      .sort((a, b) => a.location - b.location)
      .map(l => `<span class="unit-box unit-loco" title="Locomotive">${l.locomotiveType}${l.vehicleNumber ? ` #${l.vehicleNumber}` : ""}</span>`);

    const wagons = (section.wagons || [])
      .sort((a, b) => a.location - b.location)
      .map(w => {
        const num = w.salesNumber ? `No.${w.salesNumber} ` : "";
        return `<span class="unit-box unit-wagon" title="Wagon">${num}${w.wagonType || "Wagon"}</span>`;
      });

    const maxSpeed = section.maximumSpeed ? `<span class="badge">Max ${section.maximumSpeed} km/h</span>` : "";
    return `<div class="consist-strip">${locos.join("")}${wagons.join("")}${maxSpeed}</div>`;
  }

  /* ==========================================================================
     5. VIEWS (STATION BOARD & SINGLE TRAIN JOURNEY)
     ========================================================================== */
  async function loadStationBoard() {
    const tbody = document.getElementById("station-tbody");
    const titleEl = document.getElementById("board-title");
    const subEl = document.getElementById("board-subtitle");

    titleEl.textContent = `${stationName(state.station)} (${state.station})`;
    subEl.textContent = `Filter: ${state.stopFilter}`;

    const includeNonStopping = state.stopFilter !== "stopping";

    try {
      const trains = await api.fetchStationTrains(state.station, includeNonStopping);
      const items = [];

      for (const train of trains) {
        const stationRows = train.timeTableRows.filter(r => r.stationShortCode === state.station);
        if (!stationRows.length) continue;

        const isStopping = stationRows.some(r => r.trainStopping);
        if (state.stopFilter === "stopping" && !isStopping) continue;
        if (state.stopFilter === "nonstopping" && isStopping) continue;

        const arrRow = stationRows.find(r => r.type === "ARRIVAL") || null;
        const depRow = stationRows.find(r => r.type === "DEPARTURE") || null;
        const refRow = depRow || arrRow;
        const sortTime = Date.parse(refRow.liveEstimateTime || refRow.actualTime || refRow.scheduledTime);
        const origin = train.timeTableRows[0]?.stationShortCode;
        const dest = train.timeTableRows[train.timeTableRows.length - 1]?.stationShortCode;

        items.push({ train, isStopping, arrRow, depRow, sortTime, origin, dest });
      }

      items.sort((a, b) => a.sortTime - b.sortTime);
      const visible = items.slice(0, 35);

      if (!visible.length) {
        tbody.innerHTML = `<tr><td colspan="7" class="empty-state">No upcoming trains match this filter at ${stationName(state.station)}.</td></tr>`;
        updateStatus(`Updated ${formatTime(new Date().toISOString(), "hhmmss", 1)}`);
        return;
      }

      const consists = await Promise.all(
        visible.map(item => api.fetchConsist(item.train.departureDate, item.train.trainNumber))
      );

      tbody.innerHTML = visible.map((item, idx) => {
        const { train, isStopping, arrRow, depRow, origin, dest } = item;
        const track = (depRow?.commercialTrack || arrRow?.commercialTrack) || "—";

        const renderCellTime = (row) => {
          if (!row) return "—";
          const sched = formatTime(row.scheduledTime);
          const liveIso = row.actualTime || row.liveEstimateTime;
          const live = liveIso ? formatTime(liveIso) : sched;
          const diff = liveIso ? formatDiff(row.scheduledTime, liveIso) : "";
          return `<div class="mono"><strong>${live}</strong>${live !== sched ? ` <span style="color:var(--muted); font-size:0.78rem;">(${sched})</span>` : ""}</div><div>${diff}</div>`;
        };

        const typeBadge = train.cancelled
          ? `<span class="badge cancelled">Cancelled</span>`
          : isStopping
          ? `<span class="badge stop">Stopping</span>`
          : `<span class="badge pass">Passing</span>`;

        return `
          <tr>
            <td>${trainLinkHTML(train)}</td>
            <td>${stationLinkHTML(origin)} → ${stationLinkHTML(dest)}</td>
            <td>${typeBadge}</td>
            <td class="mono">${track}</td>
            <td>${renderCellTime(arrRow)}</td>
            <td>${renderCellTime(depRow)}</td>
            <td>${renderConsistHTML(consists[idx], state.station)}</td>
          </tr>
        `;
      }).join("");

      updateStatus(`Updated ${formatTime(new Date().toISOString(), "hhmmss", 1)} (${visible.length} trains)`);
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-state">Error loading station data: ${err.message}</td></tr>`;
      updateStatus("Fetch error");
    }
  }

  async function loadTrainJourney() {
    const container = document.getElementById("journey-result");
    if (!state.trainNumber || !state.departureDate) {
      container.innerHTML = `<div class="card"><div class="empty-state">Enter a train number and departure date above, or click any train on the Station Board.</div></div>`;
      return;
    }

    container.innerHTML = `<div class="card"><div class="empty-state">Loading train ${state.trainNumber} (${state.departureDate})...</div></div>`;

    try {
      const [trains, consist] = await Promise.all([
        api.fetchTrain(state.departureDate, state.trainNumber),
        api.fetchConsist(state.departureDate, state.trainNumber)
      ]);

      if (!trains.length) {
        container.innerHTML = `<div class="card"><div class="empty-state">Train ${state.trainNumber} not found on ${state.departureDate}.</div></div>`;
        return;
      }

      const train = trains[0];
      const origin = train.timeTableRows[0]?.stationShortCode;
      const dest = train.timeTableRows[train.timeTableRows.length - 1]?.stationShortCode;

      // Consist sections with clickable endpoint stations
      let consistBlock = `<p style="color:var(--muted); margin:0;">No consist data reported for this train.</p>`;
      if (consist && consist.journeySections?.length) {
        consistBlock = consist.journeySections.map(sec => {
          const fromCode = sec.beginTimeTableRow?.stationShortCode || "";
          const toCode = sec.endTimeTableRow?.stationShortCode || "";
          return `
            <div style="margin-bottom:0.75rem;">
              <div style="font-size:0.82rem; color:var(--muted); margin-bottom:0.25rem;">
                Section: ${stationLinkHTML(fromCode)} → ${stationLinkHTML(toCode)} ${sec.totalLength ? `(${sec.totalLength} m)` : ""}
              </div>
              ${renderConsistHTML({ journeySections: [sec] })}
            </div>
          `;
        }).join("");
      }

      // Group timetable rows by station visit (Ainola, Kytömaa, Kerava, etc.)
      const stops = [];
      for (const row of train.timeTableRows) {
        const last = stops[stops.length - 1];
        if (last && last.stationShortCode === row.stationShortCode && row.type === "DEPARTURE" && !last.dep) {
          last.dep = row;
        } else {
          stops.push({
            stationShortCode: row.stationShortCode,
            stopping: row.trainStopping,
            commercialStop: row.commercialStop,
            arr: row.type === "ARRIVAL" ? row : null,
            dep: row.type === "DEPARTURE" ? row : null
          });
        }
      }

      const rowsHTML = stops.map(stop => {
        const ref = stop.dep || stop.arr;
        const passed = Boolean(ref?.actualTime);
        const isCurrentStation = stop.stationShortCode === state.station;
        const track = stop.dep?.commercialTrack || stop.arr?.commercialTrack || "—";

        const fmtCell = (r) => {
          if (!r) return "—";
          const sched = formatTime(r.scheduledTime);
          const actualOrEst = r.actualTime || r.liveEstimateTime;
          const live = actualOrEst ? formatTime(actualOrEst) : sched;
          const diff = actualOrEst ? formatDiff(r.scheduledTime, actualOrEst) : "";
          const tag = r.actualTime ? "Actual" : (r.liveEstimateTime ? "Est" : "");
          return `<span class="mono"><strong>${live}</strong></span> <span style="font-size:0.75rem; color:var(--muted);">(${sched}) ${tag}</span> ${diff}`;
        };

        const rowClass = `${passed ? "row-passed" : ""} ${isCurrentStation ? "row-highlight" : ""}`.trim();
        const stopBadge = stop.stopping
          ? `<span class="badge stop">${stop.commercialStop ? "Stop" : "Tech Stop"}</span>`
          : `<span class="badge pass">Pass</span>`;

        return `
          <tr class="${rowClass}">
            <td>${stationLinkHTML(stop.stationShortCode, true)}</td>
            <td>${stopBadge}</td>
            <td class="mono">${track}</td>
            <td>${fmtCell(stop.arr)}</td>
            <td>${fmtCell(stop.dep)}</td>
          </tr>
        `;
      }).join("");

      container.innerHTML = `
        <div class="card">
          <div class="card-header">
            <div>
              <strong>${trainDisplayName(train)}</strong> — ${stationLinkHTML(origin)} → ${stationLinkHTML(dest)}
              <span class="badge" style="margin-left:0.4rem;">${train.trainCategory}</span>
              ${train.runningCurrently ? `<span class="badge stop">Running</span>` : ""}
              ${train.cancelled ? `<span class="badge cancelled">Cancelled</span>` : ""}
            </div>
            <button type="button" class="secondary" id="back-to-board-btn">← Back to ${stationName(state.station)}</button>
          </div>
          <div class="consist-section-wrap">
            <div class="consist-section-title">Train Consist</div>
            ${consistBlock}
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Station</th>
                  <th>Stop Type</th>
                  <th>Track</th>
                  <th>Arrival</th>
                  <th>Departure</th>
                </tr>
              </thead>
              <tbody>
                ${rowsHTML}
              </tbody>
            </table>
          </div>
        </div>
      `;

      document.getElementById("back-to-board-btn").addEventListener("click", () => {
        switchView("station");
      });

      updateStatus(`Train ${train.trainNumber} updated ${formatTime(new Date().toISOString(), "hhmmss", 1)}`);
    } catch (err) {
      container.innerHTML = `<div class="card"><div class="empty-state">Error loading train journey: ${err.message}</div></div>`;
    }
  }

  /* ==========================================================================
     6. NAVIGATION, URL HASH SYNC & UI BINDINGS
     ========================================================================== */
  function updateStatus(text) {
    document.getElementById("status-pill").textContent = text;
  }

  function syncHash() {
    const params = new URLSearchParams();
    params.set("view", state.view);
    params.set("station", state.station);
    params.set("stop", state.stopFilter);
    params.set("fmt", state.timeFormat);
    params.set("round", String(state.roundSeconds));
    if (state.view === "journey" && state.trainNumber) {
      params.set("train", state.trainNumber);
      params.set("date", state.departureDate);
    }
    history.replaceState(null, "", `#${params.toString()}`);
  }

  function readHash() {
    const raw = window.location.hash.replace(/^#/, "");
    if (!raw) return;
    const params = new URLSearchParams(raw);
    state.view = params.get("view") === "journey" ? "journey" : "station";
    if (params.get("station")) state.station = params.get("station").toUpperCase();
    if (["stopping", "nonstopping", "all"].includes(params.get("stop"))) {
      state.stopFilter = params.get("stop");
    }
    if (["hhmm", "hhmmss"].includes(params.get("fmt"))) {
      state.timeFormat = params.get("fmt");
    }
    if ([1, 5, 15, 30].includes(Number(params.get("round")))) {
      state.roundSeconds = Number(params.get("round"));
    }
    if (params.get("train")) state.trainNumber = params.get("train");
    if (params.get("date")) state.departureDate = params.get("date");
  }

  function switchView(viewName) {
    state.view = viewName;
    document.getElementById("view-station").hidden = viewName !== "station";
    document.getElementById("view-journey").hidden = viewName !== "journey";
    document.getElementById("tab-station").className = viewName === "station" ? "active" : "secondary";
    document.getElementById("tab-journey").className = viewName === "journey" ? "active" : "secondary";
    syncHash();
    refreshActiveView();
  }

  function openStation(code) {
    const upper = code.toUpperCase();
    if (!state.stationsMap.has(upper)) return;
    state.station = upper;
    document.getElementById("station-input").value = `${stationName(upper)} (${upper})`;
    switchView("station");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function openTrainJourney(date, num) {
    state.departureDate = date;
    state.trainNumber = String(num);
    document.getElementById("train-date-input").value = date;
    document.getElementById("train-number-input").value = num;
    switchView("journey");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function refreshActiveView() {
    if (document.hidden) return;
    if (state.view === "station") loadStationBoard();
    else loadTrainJourney();
  }

  async function initStations() {
    const data = await api.fetchStations();
    const datalist = document.getElementById("stations-datalist");
    datalist.innerHTML = "";
    data.forEach(st => {
      const cleanName = st.stationName.replace(/ asema$/, "");
      state.stationsMap.set(st.stationShortCode, cleanName);
      state.stationsReverse.set(st.stationShortCode.toLowerCase(), st.stationShortCode);
      state.stationsReverse.set(cleanName.toLowerCase(), st.stationShortCode);
      state.stationsReverse.set(st.stationName.toLowerCase(), st.stationShortCode);
      if (st.passengerTraffic) {
        const opt = document.createElement("option");
        opt.value = `${cleanName} (${st.stationShortCode})`;
        datalist.appendChild(opt);
      }
    });
  }

  function bindUI() {
    // Global delegated click listener for all dynamic station & train links
    document.addEventListener("click", e => {
      const stationEl = e.target.closest(".station-link");
      if (stationEl) {
        e.preventDefault();
        openStation(stationEl.dataset.station);
        return;
      }

      const trainEl = e.target.closest(".train-link");
      if (trainEl) {
        e.preventDefault();
        openTrainJourney(trainEl.dataset.date, trainEl.dataset.num);
      }
    });

    // Browser back/forward button support
    window.addEventListener("hashchange", () => {
      readHash();
      document.getElementById("station-input").value = `${stationName(state.station)} (${state.station})`;
      document.getElementById("train-date-input").value = state.departureDate;
      document.getElementById("train-number-input").value = state.trainNumber;
      switchView(state.view);
    });

    const stationInput = document.getElementById("station-input");
    stationInput.value = `${stationName(state.station)} (${state.station})`;

    const applyStationInput = () => {
      const val = stationInput.value.trim();
      const parenMatch = val.match(/\(([A-Za-z0-9_]+)\)$/);
      const candidate = parenMatch ? parenMatch[1].toUpperCase() : state.stationsReverse.get(val.toLowerCase());
      if (candidate && state.stationsMap.has(candidate)) {
        openStation(candidate);
      }
    };

    stationInput.addEventListener("change", applyStationInput);
    stationInput.addEventListener("keydown", e => {
      if (e.key === "Enter") { e.preventDefault(); applyStationInput(); }
    });

    const bindSegmented = (groupId, initialVal, onChange) => {
      const group = document.getElementById(groupId);
      group.querySelectorAll("button").forEach(btn => {
        btn.classList.toggle("active", btn.dataset.val === initialVal);
        btn.addEventListener("click", () => {
          group.querySelectorAll("button").forEach(b => b.classList.remove("active"));
          btn.classList.add("active");
          onChange(btn.dataset.val);
        });
      });
    };

    bindSegmented("stop-filter-group", state.stopFilter, val => {
      state.stopFilter = val;
      syncHash();
      if (state.view === "station") loadStationBoard();
    });

    bindSegmented("format-group", state.timeFormat, val => {
      state.timeFormat = val;
      syncHash();
      refreshActiveView();
    });

    const roundSelect = document.getElementById("round-select");
    roundSelect.value = String(state.roundSeconds);
    roundSelect.addEventListener("change", () => {
      state.roundSeconds = Number(roundSelect.value);
      syncHash();
      refreshActiveView();
    });

    document.getElementById("tab-station").addEventListener("click", () => switchView("station"));
    document.getElementById("tab-journey").addEventListener("click", () => switchView("journey"));
    document.getElementById("refresh-btn").addEventListener("click", refreshActiveView);

    document.getElementById("train-date-input").value = state.departureDate;
    document.getElementById("train-number-input").value = state.trainNumber;
    document.getElementById("journey-form").addEventListener("submit", e => {
      e.preventDefault();
      state.trainNumber = document.getElementById("train-number-input").value.trim();
      state.departureDate = document.getElementById("train-date-input").value;
      syncHash();
      loadTrainJourney();
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refreshActiveView();
    });
  }

  async function init() {
    readHash();
    await initStations();
    bindUI();
    switchView(state.view);
    state.pollTimer = setInterval(refreshActiveView, POLL_MS);
  }

  init();
})();
