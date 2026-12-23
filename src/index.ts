const queryString = window.location.search;
const urlParams = new URLSearchParams(queryString);

import {
  bindFullscreenToggle,
  bindPauseToggle,
  createStage,
} from './utilities/dom';
import { isDemo } from './utilities/env';

type GameModule = { default: (state: object) => unknown };

const apps = new Map<string, () => Promise<unknown>>([
  ['highway', () => import(`./games/highway/main.js`)],
  ['circuit', () => import(`./games/circuit/main.js`)],
  ['cave', () => import(`./games/cave/main.js`)],
  ['climb', () => import(`./games/climb/main.js`)],
]);

const ul = document.createElement('ul');
ul.classList.add('game-menu');

apps.forEach((_game, key) => {
  const li = document.createElement('li');
  li.innerHTML = `<a href="?game=${key}">${key}</a>`;
  ul.appendChild(li);
});

const game = urlParams.get('game') || '';
const app = apps.get(game);

if (app) {
  // the dock lives in the stage, so it centers on the canvas instead of the
  // page: an open side panel never clips it
  const stage = createStage();
  stage.appendChild(ul);
  // the demo profile is a light showcase: flag it on the body so the CSS can
  // hide the score board there (mobile hides it and shows the note instead)
  if (isDemo) document.body.classList.add('demo');
  // mobile visitors lose the score board and the trainer panel; this note,
  // shown by the mobile CSS only, points them at the desktop layout
  const note = document.createElement('div');
  note.className = 'desktop-note';
  note.textContent = 'More information is visible on desktop';
  stage.appendChild(note);
  // P pauses every game: halts the loop and shows PAUSED mid-scene
  bindPauseToggle(stage);
  // the fullscreen chip lives in the stage corner, like the pause banner
  bindFullscreenToggle(stage);
  const state = {};
  app().then((mod) => (mod as GameModule).default(state));
} else {
  ul.classList.add('big');
  document.body.appendChild(ul);
}
