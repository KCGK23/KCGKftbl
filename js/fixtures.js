import {
  auth,
  fixturesCollection,
  statsDocRef,
  getDocs,
  getDoc,
  query,
  orderBy,
  addDoc,
  doc,
  updateDoc,
  deleteDoc,
  serverTimestamp
} from './firebase.js';
import { getTeamLogoUrl, loadCustomTeamLogos } from './team-logos.js';

export const LOCAL_FIXTURE_KEY = 'localFixtures';
export const HOME_TEAM_NAME = 'Renfrew Juniors';

const DEFAULT_OPPONENT_LOGO =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 120 120'%3E%3Crect width='120' height='120' rx='20' fill='%231a3964'/%3E%3Cpath d='M60 18 94 32v27c0 22-14 37-34 44C40 96 26 81 26 59V32z' fill='%234f9dff' opacity='.9'/%3E%3Cpath d='M60 33v51M41 50h38' stroke='white' stroke-width='8' stroke-linecap='round'/%3E%3C/svg%3E";

let currentFixtures = [];
let lastFixtureRender = null;
let fixtureStatusRefreshInterval = null;

export function isGoalkeeperAppearance(fixture) {
  // Legacy fixtures predate appearance tracking and retain their old full-match meaning.
  return fixture.goalkeeperParticipation !== 'none';
}

export function getGoalsConcededWhilePlaying(fixture) {
  const conceded = Math.max(0, Number(fixture.awayScore) || 0);
  if (!conceded || fixture.goalkeeperParticipation === 'none') return 0;

  const participation = fixture.goalkeeperParticipation || 'full';
  const scoreAtSubstitution = fixture.opponentScoreAtSubstitution;
  if (Number.isFinite(Number(scoreAtSubstitution)) && scoreAtSubstitution !== null && scoreAtSubstitution !== '') {
    return participation === 'subbed-on'
      ? Math.max(0, conceded - Number(scoreAtSubstitution))
      : participation === 'subbed-off'
        ? Math.min(conceded, Number(scoreAtSubstitution))
        : conceded;
  }

  // Support fixtures saved with the earlier goal-minute version of this editor.
  const start = participation === 'subbed-on'
    ? Number(fixture.goalkeeperEntryMinute ?? 0)
    : 0;
  const end = participation === 'subbed-off'
    ? Number(fixture.goalkeeperExitMinute ?? 90)
    : 150;
  const minutes = Array.isArray(fixture.opponentGoalMinutes)
    ? fixture.opponentGoalMinutes.map(Number).filter(Number.isFinite)
    : null;

  // Without event data, preserve the historic score-based total.
  if (minutes === null || minutes.length !== conceded) return conceded;
  return minutes.filter(minute => minute >= start && minute <= end).length;
}


/* =========================================================
   LOCAL FIXTURES
========================================================= */

export function getLocalFixtures() {
  try {
    const raw = localStorage.getItem(LOCAL_FIXTURE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function saveLocalFixtures(fixtures) {
  localStorage.setItem(
    LOCAL_FIXTURE_KEY,
    JSON.stringify(fixtures)
  );
}

export function getFixtures() {
  return currentFixtures;
}

// A postponed fixture must never fall back to its original kick-off time.
export function getEffectiveFixtureTime(fixture) {
  return fixture?.status === 'postponed'
    ? String(fixture.rescheduledTime || '').trim()
    : String(fixture?.time || '').trim();
}


/* =========================================================
   LOAD FIXTURES
========================================================= */

export async function loadFixtures() {
  await loadCustomTeamLogos();

  let fixtures = [];
  let remoteFailed = false;

  try {
    const snapshot = await getDocs(
      query(
        fixturesCollection,
        orderBy('date')
      )
    );

   fixtures = snapshot.docs.map(doc => ({
  id: doc.id,
  ...doc.data()
}));

  } catch (error) {
    console.warn(
      'Remote fixture load failed:',
      error
    );

    remoteFailed = true;
  }

  // Only use local data when the remote request failed. An empty remote collection
  // is authoritative; otherwise deleted fixtures can reappear from stale local storage.
  if (remoteFailed && !fixtures.length) {
    fixtures = getLocalFixtures();
  }

  currentFixtures = fixtures;

  return {
    fixtures,
    remoteFailed
  };
}


/* =========================================================
   FILTERS
========================================================= */

function isPastRescheduledFixture(fixture) {
  if (fixture.status !== 'postponed' || !fixture.rescheduledDate) return false;
  const rescheduled = new Date(`${fixture.rescheduledDate}T00:00:00`);
  if (Number.isNaN(rescheduled.getTime())) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return rescheduled < today;
}

export function getAutomaticMatchStatus(fixture) {
  const storedStatus = fixture.status;
  if (storedStatus === 'abandoned' || storedStatus === 'completed' ||
      (storedStatus === 'postponed' && !fixture.rescheduledDate)) {
    return storedStatus;
  }
  const useRescheduled = storedStatus === 'postponed' && Boolean(fixture.rescheduledDate);
  const dateText = String(useRescheduled ? fixture.rescheduledDate : fixture.date || '').trim();
  const timeText = getEffectiveFixtureTime(fixture);
  if (!dateText || !timeText) {
    if (useRescheduled && dateText) return 'upcoming';
    return typeof fixture.homeScore === 'number' && typeof fixture.awayScore === 'number'
      ? 'completed'
      : storedStatus || 'upcoming';
  }

  let year, month, day;
  let match = dateText.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) [, year, month, day] = match.map(Number);
  else {
    match = dateText.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (match) [, day, month, year] = match.map(Number);
    else return storedStatus || 'upcoming';
  }

  const time = timeText.match(/^(\d{1,2}):(\d{2})$/);
  if (!time) {
    return typeof fixture.homeScore === 'number' && typeof fixture.awayScore === 'number'
      ? 'completed'
      : storedStatus || 'upcoming';
  }
  const kickoff = new Date(year, month - 1, day, Number(time[1]), Number(time[2]), 0, 0);
  if (Number.isNaN(kickoff.getTime())) return storedStatus || 'upcoming';

  const now = Date.now();
  if (now < kickoff.getTime()) return 'upcoming';
  if (now < kickoff.getTime() + 80 * 60 * 1000) return 'in-progress';
  return 'completed';
}

function getEffectiveFixtureStatus(fixture) {
  if (isPastRescheduledFixture(fixture)) return 'completed';
  return getAutomaticMatchStatus(fixture);
}

function getFixtureTimestamp(fixture) {
  // A postponed fixture with a confirmed rescheduled date belongs in the
  // fixture list at its new date, not at the original postponed date.
  const effectiveDate = fixture.status === 'postponed' && fixture.rescheduledDate
    ? fixture.rescheduledDate
    : fixture.date;
  const date = String(effectiveDate || '').trim();
  const isoDate = date.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  const ukDate = date.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  let timestamp = 0;

  if (isoDate) {
    timestamp = Date.UTC(Number(isoDate[1]), Number(isoDate[2]) - 1, Number(isoDate[3]));
  } else if (ukDate) {
    timestamp = Date.UTC(Number(ukDate[3]), Number(ukDate[2]) - 1, Number(ukDate[1]));
  } else {
    const parsed = Date.parse(date);
    if (Number.isFinite(parsed)) timestamp = parsed;
  }

  const effectiveTime = getEffectiveFixtureTime(fixture);
  const time = String(effectiveTime || '').match(/^(\d{1,2}):(\d{2})/);
  if (time) timestamp += (Number(time[1]) * 60 + Number(time[2])) * 60_000;
  return timestamp;
}

export function filterFixtures(
  fixtures,
  filter
) {

  if (filter === 'upcoming') {
    return fixtures.filter(fixture => {
      const status = getEffectiveFixtureStatus(fixture);
      // Keep postponed and abandoned fixtures visible in the default Upcoming tab.
      return status !== 'completed';
    }).sort((a, b) => getFixtureTimestamp(a) - getFixtureTimestamp(b));
  }

  if (filter === 'results') {
    return fixtures.filter(fixture => {
      const status = getEffectiveFixtureStatus(fixture);
      return status === 'completed';
    }).sort((a, b) => getFixtureTimestamp(b) - getFixtureTimestamp(a));
  }

  if (filter === 'league') {
    return fixtures.filter(fixture =>
      fixture.competition &&
      fixture.competition
        .toLowerCase()
        .includes('league')
    ).sort((a, b) => getFixtureTimestamp(a) - getFixtureTimestamp(b));
  }

  if (filter === 'other') {
    return fixtures.filter(fixture =>
      !fixture.competition ||
      !fixture.competition
        .toLowerCase()
        .includes('league')
    ).sort((a, b) => getFixtureTimestamp(a) - getFixtureTimestamp(b));
  }

  // Keep the full fixture list in date order too, using a confirmed
  // rescheduled date wherever one has been entered.
  return [...fixtures].sort((a, b) => getFixtureTimestamp(a) - getFixtureTimestamp(b));
}


/* =========================================================
   CREATE FIXTURE CARD
========================================================= */

export function createFixtureItem(fixture) {

  const scoreText =
    typeof fixture.homeScore === 'number' &&
    typeof fixture.awayScore === 'number';

  const fixtureStatus = getAutomaticMatchStatus(fixture);
  const statusLabels = {
    upcoming: 'UPCOMING FIXTURE',
    'in-progress': 'IN PROGRESS',
    completed: 'COMPLETED',
    postponed: 'POSTPONED TILL LATER DATE',
    abandoned: 'ABANDONED'
  };
  // Keep the stored status as postponed for admin history, but show a confirmed new date as a normal upcoming fixture.
  const isRescheduled = fixtureStatus === 'postponed' && Boolean(fixture.rescheduledDate);
  const rescheduledAndPast = isPastRescheduledFixture(fixture);
  // Keep postponed fixtures explicitly postponed until a replacement date is entered.
  // Once a replacement date exists, automatic status handling treats it as a normal fixture.
  const displayStatus = rescheduledAndPast ? 'completed' : fixtureStatus;
  const displayedDate = isRescheduled
    ? new Date(fixture.rescheduledDate + 'T12:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
    : (fixture.date || 'Date TBC');
  const displayedTime = getEffectiveFixtureTime(fixture);
  const statusLabel = rescheduledAndPast
    ? 'RESCHEDULED · COMPLETED'
    : (statusLabels[displayStatus] || statusLabels.upcoming);
  const goalkeeperAppearance = scoreText && displayStatus === 'completed'
    ? (() => {
        const participation = fixture.goalkeeperParticipation || 'full';
        const labels = {
          full: 'Played full game',
          'subbed-on': 'Subbed on',
          'subbed-off': 'Subbed off',
          none: 'Did not play'
        };
        const played = isGoalkeeperAppearance(fixture);
        const conceded = getGoalsConcededWhilePlaying(fixture);
        const concededText = conceded === 1 ? '1 goal conceded' : `${conceded} goals conceded`;
        return `<div class="goalkeeper-appearance-badge"><strong>🧤 Kyle: ${labels[participation] || labels.full}</strong>${played ? `<span>${concededText} while playing</span>` : ''}</div>`;
      })()
    : '';

  let scoreClass = '';

  if (scoreText) {

    if (
      fixture.homeScore >
      fixture.awayScore
    ) {
      scoreClass = 'score-win';

    } else if (
      fixture.homeScore <
      fixture.awayScore
    ) {
      scoreClass = 'score-loss';

    } else {
      scoreClass = 'score-draw';
    }
  }


  const item =
    document.createElement('li');

  item.className =
    'fixture-item';


  const DEFAULT_HOME_LOGO =
  new URL('../assets/images/team-logo.png', import.meta.url).href;

const homeLogo =
  fixture.homeLogoUrl ||
  fixture.homeLogo ||
  DEFAULT_HOME_LOGO;

  const opponentLogo =
    fixture.opponentLogoUrl ||
    fixture.opponentLogo ||
    fixture.awayLogoUrl ||
    fixture.awayLogo ||
    getTeamLogoUrl(fixture.opponent) ||
    DEFAULT_OPPONENT_LOGO;


  /* CARD COUNTS */

  const homeYellow =
    Number(fixture.homeYellowCards || 0);

  const homeRed =
    Number(fixture.homeRedCards || 0);

  const awayYellow =
    Number(fixture.awayYellowCards || 0);

  const awayRed =
    Number(fixture.awayRedCards || 0);

    const playerCard =
  fixture.playerCard || 'none';

const playerCardDisplay =
  playerCard === 'yellow'
    ? '<div class="player-card-counts">🟨 Kyle</div>'
    : playerCard === 'red'
      ? '<div class="player-card-counts">🟥 Kyle</div>'
      : '';

  const homeCards =
    homeYellow > 0 || homeRed > 0
      ? `
        <div class="team-card-counts">

          ${
            homeYellow > 0
              ? `<span class="yellow-card-count">
                   🟨 ${homeYellow}
                 </span>`
              : ''
          }

          ${
            homeRed > 0
              ? `<span class="red-card-count">
                   🟥 ${homeRed}
                 </span>`
              : ''
          }

        </div>
      `
      : '';


  const awayCards =
    awayYellow > 0 || awayRed > 0
      ? `
        <div class="team-card-counts">

          ${
            awayYellow > 0
              ? `<span class="yellow-card-count">
                   🟨 ${awayYellow}
                 </span>`
              : ''
          }

          ${
            awayRed > 0
              ? `<span class="red-card-count">
                   🟥 ${awayRed}
                 </span>`
              : ''
          }

        </div>
      `
      : '';


  item.innerHTML = `

    <div class="fixture-card-header">

      <span class="fixture-status fixture-status--${displayStatus}">
        ${statusLabel}
      </span>

      <span class="fixture-competition">
        ${fixture.competition || 'Friendly'}
      </span>

    </div>


    <div class="fixture-matchup">


      <!-- RENFREW -->

      <div class="fixture-team">

        <div class="fixture-logo-shell">

          <img
            class="fixture-team-logo"
            src="${homeLogo}"
            alt="${HOME_TEAM_NAME} logo"
          />

        </div>

        <h4>
  ${HOME_TEAM_NAME}
</h4>

${homeCards}

${playerCardDisplay}

      </div>


      <!-- SCORE -->

      <div class="fixture-versus">

        ${
          scoreText
            ? `
              <span
                class="score-badge ${scoreClass}"
              >
                ${fixture.homeScore}
                -
                ${fixture.awayScore}
              </span>
            `
            : `
              <span>VS</span>
            `
        }

      </div>


      <!-- OPPONENT -->

      <div class="fixture-team">

        <div class="fixture-logo-shell">

          <img
            class="fixture-team-logo"
            src="${opponentLogo}"
            alt="${fixture.opponent || 'Opponent'} logo"
          />

        </div>

        <h4>
          ${fixture.opponent || 'Opponent'}
        </h4>

        ${awayCards}

      </div>

    </div>


    <div class="fixture-meta">

      <span>
        📍 ${fixture.location || 'Location TBC'}
      </span>

      <span>
        📅 ${displayedDate}
      </span>

      ${!isRescheduled && fixtureStatus === 'postponed' ? '<span class="fixture-rescheduled-date">↪ Rescheduled date TBC</span>' : ''}

      ${displayedTime ? `<span>🕐 Kick-off ${displayedTime}</span>` : ''}

    </div>

    ${goalkeeperAppearance}

    ${
      fixture.manOfTheMatch === true
        ? `
          <span class="motm-badge">
            🏆 MAN OF THE MATCH
          </span>
        `
        : ''
    }


    ${
      fixture.report
        ? `
          <button
            class="view-report-button"
            type="button"
          >
            View Match Report
          </button>

          <div class="match-report hidden">

            <h5>Match Report</h5>

            <p></p>

          </div>
        `
        : ''
    }


    <div class="fixture-actions">

      ${
        auth.currentUser
          ? `
            <button
              class="report-button"
              data-id="${fixture.id}"
            >
              Match Report
            </button>
          `
          : ''
      }

      ${
        auth.currentUser && fixture.id
          ? `
            <button
              class="delete-fixture-button"
              data-id="${fixture.id}"
            >
              Delete
            </button>
          `
          : ''
      }

    </div>

  `;


  /* =======================================================
     LOGO FALLBACK
  ======================================================= */

  item
    .querySelectorAll('.fixture-team-logo')
    .forEach(logo => {

      logo.addEventListener(
        'error',
        () => {
          logo.src =
            DEFAULT_OPPONENT_LOGO;
        },
        { once: true }
      );

    });


  /* =======================================================
     MATCH REPORT
  ======================================================= */

  const reportButton =
    item.querySelector(
      '.report-button'
    );

  const viewReportButton =
    item.querySelector(
      '.view-report-button'
    );

  const matchReport =
    item.querySelector(
      '.match-report'
    );


  if (reportButton) {

    reportButton.addEventListener(
      'click',
      () => {

        if (
          typeof window.openMatchReport ===
          'function'
        ) {
          window.openMatchReport(
            fixture
          );
        }

      }
    );

  }


  if (
    viewReportButton &&
    matchReport
  ) {

    matchReport
      .querySelector('p')
      .textContent =
      fixture.report || '';


    viewReportButton.addEventListener(
      'click',
      function () {

        matchReport.classList.toggle(
          'hidden'
        );

        this.textContent =
          matchReport.classList.contains(
            'hidden'
          )
            ? 'View Match Report'
            : 'Hide Match Report';

      }
    );

  }


  /* =======================================================
     DELETE
  ======================================================= */

  const deleteButton =
    item.querySelector(
      '.delete-fixture-button'
    );

  if (deleteButton) {

    deleteButton.addEventListener(
      'click',
      () => {
        deleteFixture(
          fixture.id
        );
      }
    );

  }


  return item;
}


/* =========================================================
   RENDER
========================================================= */

export function renderFixtures(
  list,
  fixtures,
  options = {}
) {

  list.innerHTML = '';
  lastFixtureRender = { list, fixtures, options };
  if (!fixtureStatusRefreshInterval) {
    fixtureStatusRefreshInterval = setInterval(() => {
      if (lastFixtureRender?.list?.isConnected) {
        renderFixtures(lastFixtureRender.list, lastFixtureRender.fixtures, lastFixtureRender.options);
      }
    }, 60_000);
  }

  const displayed =
    filterFixtures(
      fixtures,
      options.filter || 'all'
    );


  if (!displayed.length) {

    list.innerHTML =
      '<li class="fixture-empty">No fixtures found.</li>';

    return;
  }


  displayed.forEach(fixture => {

    list.appendChild(
      createFixtureItem(
        fixture
      )
    );

  });

}


/* =========================================================
   ADD FIXTURE
========================================================= */

export async function addFixture({
  date,
  time,
  opponent,
  competition,
  location
}) {

  const payload = {

    date,

    time: time || '',

    opponent,

    competition:
      competition || 'Friendly',

    location:
      location || 'TBC',

    status: 'upcoming',

    goalkeeperParticipation: 'none',

    manOfTheMatch:
      false,

    createdAt:
      serverTimestamp()

  };


  try {
    const seasonSnapshot = await getDoc(statsDocRef);
    const currentSeasonName = seasonSnapshot.exists()
      ? seasonSnapshot.data().currentSeasonName
      : '';
    if (currentSeasonName) payload.season = currentSeasonName;

    const docRef =
      await addDoc(
        fixturesCollection,
        payload
      );

    return {

      remoteSaved: true,

      fixture: {
        id: docRef.id,
        ...payload
      }

    };

  } catch (error) {

    console.warn(
      'Saving fixture locally due to remote failure:',
      error
    );

    const fixtures =
      getLocalFixtures();

    fixtures.push(payload);

    saveLocalFixtures(
      fixtures
    );

    return {

      remoteSaved: false,

      fixture: payload,

      error

    };

  }

}


/* =========================================================
   DELETE
========================================================= */

export async function deleteFixture(
  fixtureId
) {

  if (
    !confirm(
      'Delete this fixture?'
    )
  ) {
    return false;
  }


  try {

    await deleteDoc(
      doc(
        fixturesCollection,
        fixtureId
      )
    );

    return true;

  } catch (error) {

    console.error(
      'Error deleting fixture:',
      error
    );

    alert(
      'Unable to delete fixture.'
    );

    return false;

  }

}


/* =========================================================
   SAVE SCORE
========================================================= */

export async function saveScore(
  id,
  homeScore,
  awayScore
) {

  await updateDoc(
    doc(
      fixturesCollection,
      id
    ),
    {

      homeScore:
        Number(homeScore),

      awayScore:
        Number(awayScore),

      scorePostedAt:
        serverTimestamp()

    }
  );

}


/* =========================================================
   SAVE MAN OF THE MATCH
========================================================= */

export async function saveManOfTheMatch(
  id,
  value
) {

  await updateDoc(
    doc(
      fixturesCollection,
      id
    ),
    {

      manOfTheMatch:
        value

    }
  );

}


/* =========================================================
   SAVE MATCH REPORT
========================================================= */

export async function editMatchReport(
  fixture
) {

  const report =
    prompt(
      'Enter match report:',
      fixture.report || ''
    );


  if (report === null) {
    return false;
  }


  try {

    await updateDoc(
      doc(
        fixturesCollection,
        fixture.id
      ),
      {

        report

      }
    );

    return true;

  } catch (error) {

    console.error(
      'Failed to save match report:',
      error
    );

    alert(
      'Unable to save match report.'
    );

    return false;

  }

}


/* =========================================================
   UPDATE COMPLETE MATCH
========================================================= */

export async function updateMatch(fixtureId, values) {

  // Extra security check — editor must be logged in
  if (!auth.currentUser) {
    throw new Error('Admin login required.');
  }

  if (!fixtureId) {
    throw new Error('No fixture selected.');
  }

  if (['subbed-on', 'subbed-off'].includes(values.goalkeeperParticipation) &&
      values.awayScore !== '' && values.awayScore !== null &&
      (values.opponentScoreAtSubstitution === '' ||
       !Number.isInteger(Number(values.opponentScoreAtSubstitution)) ||
       Number(values.opponentScoreAtSubstitution) < 0 ||
       Number(values.opponentScoreAtSubstitution) > Number(values.awayScore))) {
    throw new Error('Enter the opponent’s score at substitution, from 0 up to the final score.');
  }

  const fixtureRef = doc(
    fixturesCollection,
    fixtureId
  );

  await updateDoc(fixtureRef, {

    date: values.date,

    time: values.time || '',

    opponent: values.opponent,

    competition:
      values.competition || 'Friendly',

    location:
      values.location || 'TBC',

    status:
      values.status || 'upcoming',

    rescheduledDate:
      values.status === 'postponed' ? (values.rescheduledDate || '') : '',

    rescheduledTime:
      values.status === 'postponed' ? (values.rescheduledTime || '') : '',

    homeScore:
      values.homeScore === ''
        ? null
        : Number(values.homeScore),

    awayScore:
      values.awayScore === ''
        ? null
        : Number(values.awayScore),

    goalkeeperParticipation:
      values.goalkeeperParticipation || 'full',

    opponentScoreAtSubstitution:
      values.opponentScoreAtSubstitution === ''
        ? null
        : Number(values.opponentScoreAtSubstitution),

    /* TEAM CARDS */

    homeYellowCards:
      Number(values.homeYellowCards || 0),

    homeRedCards:
      Number(values.homeRedCards || 0),

    awayYellowCards:
      Number(values.awayYellowCards || 0),

    awayRedCards:
      Number(values.awayRedCards || 0),

    /* KYLE'S CARDS */

  playerCard:
  values.playerCard || 'none',

    /* OTHER MATCH INFORMATION */

    manOfTheMatch:
      Boolean(values.manOfTheMatch),

    report:
      values.report || '',

    updatedAt:
      serverTimestamp()

  });

  return true;
}
