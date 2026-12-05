import * as THREE from 'three';
import { createRenderer } from './world/renderer.js';
import { loadWorld } from './world/loadWorld.js';
import { FirstPersonPlayer } from './player/FirstPersonPlayer.js';
import { Input } from './input/Input.js';
import { loadWeapon, animateWeapon } from './player/WeaponModel.js';
import { WeaponSystem } from './player/WeaponSystem.js';
import { SpatialAudio } from './audio/SpatialAudio.js';
import { SupabaseMultiplayer, cleanUsername } from './network/SupabaseMultiplayer.js';
import { RemotePlayers } from './network/RemotePlayers.js';

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9ab0b4);
scene.fog = new THREE.Fog(0x9ab0b4, 150, 360);
scene.add(new THREE.HemisphereLight(0xe4efff, 0x544d3d, 2.0));
const sun = new THREE.DirectionalLight(0xffedcf, 2.5);
sun.position.set(-80, 120, 55);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = -110;
sun.shadow.camera.right = 110;
sun.shadow.camera.top = 110;
sun.shadow.camera.bottom = -110;
sun.shadow.camera.near = 1;
sun.shadow.camera.far = 320;
sun.shadow.bias = -0.00015;
scene.add(sun);

const camera = new THREE.PerspectiveCamera(65, innerWidth / innerHeight, 0.1, 900);
scene.add(camera);
const renderer = createRenderer(document.querySelector('#view'));
const controls = { isLocked: false };
const input = new Input();
const audio = new SpatialAudio(camera);
void audio.preload();
const player = new FirstPersonPlayer(camera, controls, input, scene, audio);
const remotes = new RemotePlayers(scene, player.avatar.material.map);
camera.layers.enable(1); // The menu camera can show the local and remote player sprites.

const fpsLabel = document.querySelector('#fps');
const pingLabel = document.querySelector('#ping');
const healthFill = document.querySelector('.health-fill');
const onlineCount = document.querySelector('#online-count');
const chatLog = document.querySelector('#chat-log');
const chatForm = document.querySelector('#chat-form');
const chatInput = document.querySelector('#chat-input');
const menu = document.querySelector('#start-menu');
const playButton = document.querySelector('#play-button');
const usernameInput = document.querySelector('#username');
const leaderboardList = document.querySelector('#leaderboard-list');

try { usernameInput.value = localStorage.getItem('totalburst.username') || 'Player'; } catch {}

function appendChat(username, text, system = false) {
  if (chatLog.querySelector('.chat-placeholder')) chatLog.replaceChildren();
  const row = document.createElement('div');
  row.className = system ? 'chat-message chat-placeholder' : 'chat-message';
  if (system) row.textContent = text;
  else {
    const name = document.createElement('span');
    name.className = 'chat-name';
    name.textContent = `${cleanUsername(username)}: `;
    row.append(name, document.createTextNode(String(text).slice(0, 120)));
  }
  chatLog.appendChild(row);
  while (chatLog.children.length > 40) chatLog.firstElementChild.remove();
  chatLog.scrollTop = chatLog.scrollHeight;
}

function renderLeaderboard(entries) {
  leaderboardList.replaceChildren();
  if (!entries.length) {
    const empty = document.createElement('li');
    empty.className = 'leaderboard-empty';
    empty.textContent = 'No scores yet';
    leaderboardList.appendChild(empty);
    return;
  }
  for (const entry of entries) {
    const row = document.createElement('li');
    row.className = 'leaderboard-row';
    for (const value of [cleanUsername(entry.username), String(entry.kills ?? 0), String(entry.deaths ?? 0)]) {
      const cell = document.createElement('span');
      cell.className = value === cleanUsername(entry.username) ? 'leaderboard-name' : '';
      cell.textContent = value;
      row.appendChild(cell);
    }
    leaderboardList.appendChild(row);
  }
}

const network = new SupabaseMultiplayer({
  onPresence: (players) => {
    onlineCount.textContent = `Players online: ${players.length}`;
    remotes.setPresent(new Set(players.map((item) => item.id).filter((id) => id !== network.userId)));
  },
  onPlayerState: (state) => {
    if (state.user_id !== network.userId) remotes.updateState(state);
  },
  onPlayerAction: (action) => handleRemoteAction(action),
  onChatMessage: (message) => appendChat(message.username, message.text),
  onLeaderboard: renderLeaderboard,
  onPing: (ping) => {
    pingLabel.textContent = `PING: ${ping} ms`;
    pingLabel.dataset.state = ping < 50 ? 'good' : ping > 150 ? 'bad' : 'warn';
  },
});

const weaponSystem = new WeaponSystem(document.querySelector('#ammo'), audio, () => player.position);
let weaponModel = null;
let gameStarted = false;
let world = null;
let menuBounds = null;
let menuOrbit = 0;
let stateSendTimer = 0;
let lastChatSentAt = 0;
let lastPingAt = 0;
let stepForRemoteSound = 'step0';

player.onAction = (type, position, yaw, soundKey) => {
  const sound = soundKey || (type === 'step' ? stepForRemoteSound : undefined);
  network.sendAction({
    type,
    position: { x: position.x, y: position.y, z: position.z },
    yaw,
    sound,
  });
};

function positionFrom(payload) {
  const p = payload?.position;
  return p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)
    ? new THREE.Vector3(p.x, p.y, p.z) : null;
}

function shotHitsLocalPlayer(action) {
  if (!world || !player.grounded) return false;
  const originData = action.origin;
  const dirData = action.direction;
  if (!originData || !dirData) return false;
  const origin = new THREE.Vector3(originData.x, originData.y, originData.z);
  const direction = new THREE.Vector3(dirData.x, dirData.y, dirData.z).normalize();
  const target = new THREE.Vector3(player.position.x, player.position.y + (player.isCrouching ? 0.75 : 1.0), player.position.z);
  const relative = target.clone().sub(origin);
  const distance = relative.dot(direction);
  if (distance < 0 || distance > 85) return false;
  const closest = origin.clone().addScaledVector(direction, distance);
  if (closest.distanceTo(target) > (player.isSliding ? 0.75 : 0.55)) return false;
  const walls = new THREE.Raycaster(origin, direction, 0, distance - 0.35).intersectObject(world.map, true);
  return walls.length === 0;
}

function handleRemoteAction(action) {
  const position = positionFrom(action);
  if (action.type === 'chat-message') {
    appendChat(action.username, action.text);
    return;
  }
  if (position) {
    if (action.type === 'shot') void audio.playAt('shot', position, 0.055);
    if (action.type === 'reload') void audio.playAt('reload', position, 0.04, 1.2);
    if (action.type === 'step' && action.sound) void audio.playAt(action.sound, position, 0.025);
    if (action.type === 'slide') void audio.playAt('slide', position, 0.035);
  }
  if (action.type === 'shot' && shotHitsLocalPlayer(action)) player.takeDamage(34, action.user_id);
  if (action.type === 'death' && action.killer_id === network.userId) void network.addStat('kills');
}

player.onDeath = (killerId) => {
  void network.addStat('deaths');
  network.sendAction({
    type: 'death',
    killer_id: killerId,
    position: { x: player.position.x, y: player.position.y, z: player.position.z },
  });
};

weaponSystem.onShot = () => {
  if (weaponModel) weaponModel.userData.recoil = 1;
  camera.updateMatrixWorld();
  const origin = camera.getWorldPosition(new THREE.Vector3());
  const direction = camera.getWorldDirection(new THREE.Vector3());
  network.sendAction({
    type: 'shot',
    position: { x: player.position.x, y: player.position.y + player.currentEyeHeight * 0.7, z: player.position.z },
    origin: { x: origin.x, y: origin.y, z: origin.z },
    direction: { x: direction.x, y: direction.y, z: direction.z },
  });
};
weaponSystem.onReload = () => network.sendAction({
  type: 'reload',
  position: { x: player.position.x, y: player.position.y + 1, z: player.position.z },
});

renderer.domElement.addEventListener('mousedown', (event) => {
  if (event.button !== 0 || !gameStarted) return;
  event.preventDefault();
  weaponSystem.shoot();
});
renderer.domElement.addEventListener('click', () => {
  if (gameStarted && !controls.isLocked && renderer.domElement.requestPointerLock) {
    const request = renderer.domElement.requestPointerLock();
    if (request?.catch) request.catch(() => {});
  }
});
document.addEventListener('pointerlockchange', () => {
  controls.isLocked = document.pointerLockElement === renderer.domElement;
});
document.addEventListener('pointermove', (event) => {
  if (controls.isLocked || renderer.domElement.matches(':hover')) player.look(event.movementX, event.movementY);
});
renderer.domElement.addEventListener('contextmenu', (event) => event.preventDefault());

const hoverSound = () => { void audio.resume().then(() => audio.playAt('hover', camera.position, 0.08)); };
playButton.addEventListener('pointerenter', hoverSound);
document.querySelector('#chat-send').addEventListener('pointerenter', hoverSound);
usernameInput.addEventListener('change', () => {
  usernameInput.value = cleanUsername(usernameInput.value);
  try { localStorage.setItem('totalburst.username', usernameInput.value); } catch {}
  void network.setUsername(usernameInput.value).catch((error) => console.warn(error));
});
playButton.addEventListener('click', async () => {
  await audio.resume();
  void audio.playAt('click', camera.position, 0.12);
  usernameInput.value = cleanUsername(usernameInput.value);
  try { localStorage.setItem('totalburst.username', usernameInput.value); } catch {}
  void network.setUsername(usernameInput.value).catch((error) => console.warn(error));
  menu.classList.add('menu-hidden');
  gameStarted = true;
  input.keys.clear();
  player.setThirdPerson(false);
  if (renderer.domElement.requestPointerLock) {
    const request = renderer.domElement.requestPointerLock();
    if (request?.catch) request.catch(() => {});
  }
});

chatForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = chatInput.value.trim().slice(0, 120);
  if (!text) return;
  const now = performance.now();
  if (now - lastChatSentAt < 700) return;
  lastChatSentAt = now;
  if (!network.sendChat(text)) {
    appendChat('', 'Chat is offline until Supabase setup is complete.', true);
  } else {
    appendChat(usernameInput.value, text);
    void audio.playAt('click', player.position, 0.08);
  }
  chatInput.value = '';
});

function updatePingColor() {
  if (pingLabel.dataset.state === 'offline') pingLabel.textContent = 'PING: --';
}

async function connectLobby() {
  try {
    await network.connect(usernameInput.value);
    chatLog.querySelector('.chat-placeholder')?.remove();
    await network.updatePing();
  } catch (error) {
    console.warn('TOTALBURST lobby is not ready:', error);
    onlineCount.textContent = 'Players online: Offline';
    pingLabel.dataset.state = 'offline';
    appendChat('', 'Lobby offline — enable anonymous sign-ins and run supabase/setup.sql.', true);
  }
}
void connectLobby();

async function loadGameWorld() {
  try {
    world = await loadWorld(scene);
    player.setWorld(world);
    const size = world.bounds.getSize(new THREE.Vector3());
    const center = world.bounds.getCenter(new THREE.Vector3());
    menuBounds = {
      center,
      radius: Math.max(size.x, size.z) * 0.62,
      height: Math.max(size.y * 0.9, 36),
    };
    weaponModel = await loadWeapon(camera);
    player.setWeapon(weaponModel);
  } catch (error) {
    console.error('Could not load the game world or pistol:', error);
  }
}
void loadGameWorld();

const clock = new THREE.Clock();
let fpsFrames = 0;
let fpsTime = 0;
function frame() {
  requestAnimationFrame(frame);
  const dt = Math.min(clock.getDelta(), 0.05);
  if (input.consumeReload()) weaponSystem.reload();
  if (gameStarted) {
    player.update(dt);
    animateWeapon(weaponModel, dt, player);
    stateSendTimer += dt;
    if (stateSendTimer >= 0.1) {
      stateSendTimer = 0;
      if (network.connected) network.sendState({
        x: player.position.x, y: player.position.y, z: player.position.z,
        yaw: player.yaw, crouching: player.isCrouching, sliding: player.isSliding,
      });
    }
  } else if (menuBounds) {
    menuOrbit += dt * 0.055;
    camera.position.set(
      menuBounds.center.x + Math.cos(menuOrbit) * menuBounds.radius,
      menuBounds.center.y + menuBounds.height,
      menuBounds.center.z + Math.sin(menuOrbit) * menuBounds.radius,
    );
    camera.lookAt(menuBounds.center.x, menuBounds.center.y + 5, menuBounds.center.z);
  }
  remotes.update(dt);
  audio.updateListener();
  healthFill.style.width = `${player.health}%`;
  healthFill.style.backgroundColor = player.health > 60 ? '#8dbb8b' : player.health > 30 ? '#d5b66e' : '#c97973';
  fpsFrames++;
  fpsTime += dt;
  if (fpsTime >= 0.3) {
    fpsLabel.textContent = `FPS: ${Math.round(fpsFrames / fpsTime)}`;
    fpsFrames = 0;
    fpsTime = 0;
  }
  if (network.connected && performance.now() - lastPingAt >= 3000) {
    lastPingAt = performance.now();
    void network.updatePing().catch(() => updatePingColor());
  }
  renderer.render(scene, camera);
}
frame();

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

addEventListener('beforeunload', () => { void network.disconnect(); });
