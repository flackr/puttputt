import { describe, expect, it } from '@jest/globals';
import type { StorageLike } from '../../src/core/settings.ts';
import { AppStore } from '../../src/ui/store.ts';
import {
  getControlsGuideModel,
  getTutorialStepView,
} from '../../src/ui/tutorial.ts';

function createMemoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
  };
}

describe('Interactive Tutorial, Bottom-Left Controls Guide, and SW Update Banner', () => {
  it('starts with the Clubhouse menu open and tutorial inactive until started, then walks desktop users through every step', () => {
    const storage = createMemoryStorage();
    const store = new AppStore({ platform: 'desktop' }, storage);

    // 1. Starts with Clubhouse menu open and tutorial inactive (opt-in from Home CTA)
    expect(store.getState().menuCollapsed).toBe(false);
    expect(store.getState().tutorial.active).toBe(false);
    expect(store.getState().tutorial.step).toBeNull();

    // Starting the tutorial closes the menu and opens choose_method centered
    store.restartTutorial();
    expect(store.getState().menuCollapsed).toBe(true);
    expect(store.getState().tutorial.active).toBe(true);
    expect(store.getState().tutorial.step).toBe('choose_method');
    const step1 = getTutorialStepView(store.getState());
    expect(step1?.kind).toBe('choice');
    expect(step1?.placement).toBe('center');
    expect(step1?.choices?.map((c) => c.method)).toEqual([
      'desktop_classic',
      'desktop_walk',
    ]);

    // 2. Choose Classic Putt -> enter_putting positioned clear of the top bar Putt button
    store.chooseTutorialPuttingMethod('desktop_classic');
    expect(store.getState().tutorial.step).toBe('enter_putting');
    expect(getTutorialStepView(store.getState())?.placement).toBe(
      'bottom-clear-top'
    );

    // Entering putting view auto-advances to aiming (using "Click & drag anywhere" phrasing)
    store.updatePutting({ active: true, walkMode: false });
    expect(store.getState().tutorial.step).toBe('aiming');
    const aimView = getTutorialStepView(store.getState());
    expect(aimView?.body.toLowerCase()).toContain('click & drag anywhere');
    expect(aimView?.placement).toBe('top-clear-bottom');

    // 3. Aiming -> auto-advances to swinging
    store.recordTutorialSignal('aim');
    expect(store.getState().tutorial.step).toBe('swinging');

    // 4. Swinging -> auto-advances to hole_overview (H only, no V!)
    store.recordTutorialSignal('swing');
    expect(store.getState().tutorial.step).toBe('hole_overview');
    const ovView = getTutorialStepView(store.getState());
    expect(ovView?.body).toContain('H');
    expect(ovView?.body).not.toContain('Press V');
    expect(ovView?.placement).toBe('bottom-clear-top');

    // 5. Entering Hole Overview -> auto-advances to pan_overview
    store.recordTutorialSignal('overview');
    expect(store.getState().tutorial.step).toBe('pan_overview');
    const panBody = getTutorialStepView(store.getState())?.body.toLowerCase();
    expect(panBody).toContain('left-click & drag to pan');
    expect(panBody).toContain('right-click & drag to orbit');

    // 6. Panning/orbiting -> auto-advances to controls_guide (hidden by default; open then hide!)
    store.recordTutorialSignal('pan_overview');
    expect(store.getState().tutorial.step).toBe('controls_guide');
    expect(store.getState().tutorial.controlsGuideCollapsed).toBe(true);
    const guideClosedView = getTutorialStepView(store.getState());
    expect(guideClosedView?.spotlight).toBe('controls_btn');

    // Opening Controls flips to hiding instruction & spotlights close button
    store.toggleControlsGuide();
    expect(store.getState().tutorial.controlsGuideCollapsed).toBe(false);
    expect(store.getState().tutorial.step).toBe('controls_guide');
    expect(getTutorialStepView(store.getState())?.spotlight).toBe(
      'controls_close_btn'
    );

    // Hiding Controls again auto-advances to solo!
    store.toggleControlsGuide();
    expect(store.getState().tutorial.controlsGuideCollapsed).toBe(true);
    expect(store.getState().tutorial.step).toBe('solo');
    // Menu is closed: sits clear of top bar and spotlights real Menu button
    const soloClosed = getTutorialStepView(store.getState());
    expect(soloClosed?.kind).toBe('try');
    expect(soloClosed?.placement).toBe('bottom-clear-top');
    expect(soloClosed?.spotlight).toBe('menu_btn');

    // Opening the real Menu spotlights the real Solo tab and clears the menu
    store.setMenuCollapsed(false);
    const soloMenuOpen = getTutorialStepView(store.getState());
    expect(soloMenuOpen?.kind).toBe('try');
    expect(soloMenuOpen?.placement).toBe('clear-menu');
    expect(soloMenuOpen?.spotlight).toBe('tab_solo');

    // Clicking the real Solo tab flips step to confirm (teaching where Solo actually lives)
    store.setActiveTab('solo');
    const soloOpened = getTutorialStepView(store.getState());
    expect(soloOpened?.kind).toBe('confirm');
    expect(soloOpened?.spotlight).toBeUndefined();

    store.advanceTutorialStep();
    expect(store.getState().tutorial.step).toBe('multiplayer');
    expect(getTutorialStepView(store.getState())?.spotlight).toBe(
      'tab_multiplayer'
    );
    store.setActiveTab('multiplayer');
    expect(getTutorialStepView(store.getState())?.kind).toBe('confirm');

    store.advanceTutorialStep();
    expect(store.getState().tutorial.step).toBe('settings');
    expect(getTutorialStepView(store.getState())?.spotlight).toBe(
      'tab_settings'
    );
    store.setActiveTab('settings');
    expect(getTutorialStepView(store.getState())?.kind).toBe('confirm');

    store.advanceTutorialStep();
    expect(store.getState().tutorial.active).toBe(false);
    expect(store.getState().tutorial.completed).toBe(true);
    expect(store.getState().tutorial.voiceTipSeen).toBe(false);

    // Reloading with the same storage remembers completion and opens menu normally
    const reloaded = new AppStore({ platform: 'desktop' }, storage);
    expect(reloaded.getState().tutorial.active).toBe(false);
    expect(reloaded.getState().tutorial.completed).toBe(true);
    expect(reloaded.getState().menuCollapsed).toBe(false);
  });

  it('guides VR players from the 2D VR button into VR and through controller reset, menu, and Lobby sign-in note', () => {
    const storage = createMemoryStorage();
    const store = new AppStore({ platform: 'desktop', xrSupported: true }, storage);
    store.restartTutorial();

    // Step 1 shows VR Headset option when WebXR is supported
    const step1 = getTutorialStepView(store.getState());
    expect(step1?.choices?.some((c) => c.method === 'vr_headset')).toBe(true);

    // Picking VR Headset instructs tapping the VR button (spotlighting vr_btn, positioned clear of top bar)
    store.chooseTutorialPuttingMethod('vr_headset');
    expect(store.getState().tutorial.step).toBe('enter_vr');
    const enterVrView = getTutorialStepView(store.getState());
    expect(enterVrView?.spotlight).toBe('vr_btn');
    expect(enterVrView?.placement).toBe('bottom-clear-top');

    // Entering VR automatically advances into vr_swing inside the headset!
    store.setXrStatus(true, true);
    expect(store.getState().tutorial.step).toBe('vr_swing');
    const vrSwingView = getTutorialStepView(store.getState());
    expect(vrSwingView?.body).toContain('single controller');
    expect(vrSwingView?.body).toContain('Trigger on either controller');
    expect(vrSwingView?.body).toContain('second controller');

    // Striking the ball -> vr_reset_ball (A / X)
    store.recordTutorialSignal('swing');
    expect(store.getState().tutorial.step).toBe('vr_reset_ball');
    expect(getTutorialStepView(store.getState())?.body).toContain('A or X');

    // Pressing Reset/Snap-to-Ball -> vr_menu_button (B / Y)
    store.recordTutorialSignal('vr_reset_ball');
    expect(store.getState().tutorial.step).toBe('vr_menu_button');
    expect(getTutorialStepView(store.getState())?.body).toContain('B or Y');

    // Opening VR Menu -> vr_close_menu (explicitly instructs closing the menu before continuing!)
    store.recordTutorialSignal('vr_menu_open');
    expect(store.getState().tutorial.step).toBe('vr_close_menu');
    expect(getTutorialStepView(store.getState())?.body).toContain('close');

    // Closing VR Menu -> vr_move -> vr_lobby_signin -> vr_settings -> completed
    store.recordTutorialSignal('vr_menu_close');
    expect(store.getState().tutorial.step).toBe('vr_move');
    store.advanceTutorialStep();
    expect(store.getState().tutorial.step).toBe('vr_lobby_signin');
    expect(getTutorialStepView(store.getState())?.body).toContain('exit VR');
    store.advanceTutorialStep();
    expect(store.getState().tutorial.step).toBe('vr_settings');
    store.advanceTutorialStep();
    expect(store.getState().tutorial.active).toBe(false);
    expect(store.getState().tutorial.completed).toBe(true);
  });

  it('instructs mobile Magic Window users to tap Enable Phone Motion Sensors before advancing to aiming', () => {
    const storage = createMemoryStorage();
    const store = new AppStore({ platform: 'mobile' }, storage);
    store.restartTutorial();

    store.chooseTutorialPuttingMethod('mobile_motion');
    expect(store.getState().tutorial.step).toBe('enter_putting');
    expect(getTutorialStepView(store.getState())?.spotlight).toBe('putt_btn');

    // Entering putting while motionPermission is still unknown stays on enter_putting and spotlights Enable button
    store.updatePutting({ active: true, motionPermission: 'unknown' });
    expect(store.getState().tutorial.step).toBe('enter_putting');
    const enableView = getTutorialStepView(store.getState());
    expect(enableView?.spotlight).toBe('enable_motion_btn');
    expect(enableView?.placement).toBe('top-clear-bottom');
    expect(enableView?.body).toContain('Enable Phone Motion Sensors');

    // Granting motion permission auto-advances to aiming
    store.updatePutting({ motionPermission: 'granted' });
    expect(store.getState().tutorial.step).toBe('aiming');
  });

  it('requires Walk Mode + addressing the ball (E) when Walk Mode is chosen on desktop', () => {
    const storage = createMemoryStorage();
    const store = new AppStore({ platform: 'desktop' }, storage);
    store.restartTutorial();

    store.chooseTutorialPuttingMethod('desktop_walk');
    expect(store.getState().tutorial.step).toBe('enter_putting');

    store.updatePutting({ walkMode: true, walkPutting: false });
    expect(store.getState().tutorial.step).toBe('enter_putting');
    expect(getTutorialStepView(store.getState())?.title).toContain('Press E');

    store.updatePutting({ walkPutting: true });
    expect(store.getState().tutorial.step).toBe('aiming');
  });

  it('triggers the one-time Multiplayer Voice Chat tip on first room join (both 2D and VR) without requiring joining voice', () => {
    const storage = createMemoryStorage();
    const store = new AppStore({ platform: 'desktop' }, storage);

    expect(store.getState().tutorial.active).toBe(false);
    expect(store.getState().tutorial.voiceTipSeen).toBe(false);

    store.setActiveRoomMeta({
      id: 1,
      name: 'Friends Green',
      code: 'ABC123',
      visibility: 'public',
      isBroadcaster: true,
      localClientId: 'me',
    });
    expect(store.getState().tutorial.active).toBe(true);
    expect(store.getState().tutorial.step).toBe('voice_chat');
    const voice2d = getTutorialStepView(store.getState());
    expect(voice2d?.placement).toBe('bottom-clear-top');
    expect(voice2d?.body).toContain('NOT connected by default');

    // In VR, the voice tip explicitly explains opening the VR Menu (B or Y) -> Join Voice
    store.setXrStatus(true, true);
    const voiceVr = getTutorialStepView(store.getState());
    expect(voiceVr?.body).toContain('NOT connected by default');
    expect(voiceVr?.body).toContain('B or Y');
    expect(voiceVr?.body).toContain('Join Voice');
    store.setXrStatus(true, false);

    store.advanceTutorialStep();
    expect(store.getState().tutorial.active).toBe(false);
    expect(store.getState().tutorial.voiceTipSeen).toBe(true);

    // Never shows again on subsequent room joins
    store.setActiveRoomMeta(null);
    store.setActiveRoomMeta({
      id: 2,
      name: 'Second Room',
      code: 'XYZ999',
      visibility: 'public',
      isBroadcaster: true,
      localClientId: 'me',
    });
    expect(store.getState().tutorial.active).toBe(false);
  });

  it('immediately disables all hints (including future voice tip) when Skip Tutorial is clicked, and supports Replay', () => {
    const storage = createMemoryStorage();
    const store = new AppStore({ platform: 'mobile' }, storage);

    expect(store.getState().tutorial.active).toBe(false);
    expect(store.getState().menuCollapsed).toBe(false);
    expect(store.getState().tutorial.controlsGuideCollapsed).toBe(true);

    store.restartTutorial();
    expect(store.getState().tutorial.active).toBe(true);
    expect(store.getState().menuCollapsed).toBe(true);

    store.skipTutorial();
    expect(store.getState().tutorial.active).toBe(false);
    expect(store.getState().tutorial.skipped).toBe(true);
    expect(store.getState().tutorial.voiceTipSeen).toBe(true);

    store.setActiveRoomMeta({
      id: 9,
      name: 'Quiet Room',
      code: 'QUIET',
      visibility: 'private',
      isBroadcaster: true,
      localClientId: 'me',
    });
    expect(store.getState().tutorial.active).toBe(false);

    // Leave room before testing Replay directly
    store.setActiveRoomMeta(null);

    // Replay closes the menu and restarts at choose_method
    store.setMenuCollapsed(false);
    store.restartTutorial();
    expect(store.getState().menuCollapsed).toBe(true);
    expect(store.getState().tutorial.active).toBe(true);
    expect(store.getState().tutorial.step).toBe('choose_method');
  });

  it('uses Right-Click + Drag phrasing and H-only Hole Overview in the Controls Guide', () => {
    const storage = createMemoryStorage();
    const store = new AppStore({ platform: 'desktop' }, storage);

    const overviewModel = getControlsGuideModel(store.getState());
    expect(overviewModel.modeTitle).toBe('Clubhouse View');
    expect(
      overviewModel.items.find((i) => i.keys === 'Right-Click + Drag')?.label
    ).toBe('Orbit');
    expect(
      overviewModel.items.find((i) => i.keys === 'Left-Click + Drag')?.label
    ).toBe('Pan');

    store.updatePutting({ active: true, walkMode: false });
    const classicModel = getControlsGuideModel(store.getState());
    expect(classicModel.modeTitle).toBe('Classic Putting');
    expect(classicModel.items.some((i) => i.keys === 'PUTT Button')).toBe(true);
    expect(
      classicModel.items.some((i) => i.keys === 'Click / Drag Scene')
    ).toBe(true);
    expect(classicModel.items.some((i) => i.keys === 'H')).toBe(true);
    expect(classicModel.items.some((i) => i.keys.includes('V'))).toBe(false);

    // Controls guide defaults hidden (collapsed); toggling opens & persists
    expect(store.getState().tutorial.controlsGuideCollapsed).toBe(true);
    store.toggleControlsGuide();
    expect(store.getState().tutorial.controlsGuideCollapsed).toBe(false);
    const reloaded = new AppStore({ platform: 'desktop' }, storage);
    expect(reloaded.getState().tutorial.controlsGuideCollapsed).toBe(false);
  });

  it('tracks Service Worker update reload banner visibility and dismissal', () => {
    const store = new AppStore();
    store.setAppUpdateAvailable(true);
    expect(store.getState().appUpdateAvailable).toBe(true);
    expect(store.getState().appUpdateDismissed).toBe(false);

    store.dismissAppUpdateBanner();
    expect(store.getState().appUpdateDismissed).toBe(true);
  });

  it('hides Clubhouse/Solo/Designer tabs while connected to a room and confirms leaving before starting the tutorial', async () => {
    const storage = createMemoryStorage();
    const store = new AppStore({ platform: 'desktop' }, storage);

    let leaveCalls = 0;
    store.bindHandlers({
      leaveRoom: async () => {
        leaveCalls += 1;
        store.setActiveRoomMeta(null);
      },
    });

    // Starts on Clubhouse tab when not in a room
    expect(store.getState().activeTab).toBe('home');

    // Connecting to a room automatically switches away from Clubhouse/Solo/Designer to Room ('multiplayer')
    store.setActiveRoomMeta({
      id: 42,
      name: 'Friday Golf',
      code: 'GOLF42',
      visibility: 'public',
      isBroadcaster: true,
      localClientId: 'c1',
    });
    expect(store.getState().activeTab).toBe('multiplayer');

    // While in a room, Clubhouse/Solo/Designer tabs clamp to 'multiplayer', while Settings remains accessible
    store.setActiveTab('home');
    expect(store.getState().activeTab).toBe('multiplayer');
    store.setActiveTab('solo');
    expect(store.getState().activeTab).toBe('multiplayer');
    store.setActiveTab('designer');
    expect(store.getState().activeTab).toBe('multiplayer');
    store.setActiveTab('settings');
    expect(store.getState().activeTab).toBe('settings');

    // Dismiss the one-time voice tip shown when joining a room
    expect(store.getState().tutorial.step).toBe('voice_chat');
    store.advanceTutorialStep();
    expect(store.getState().tutorial.active).toBe(false);

    // Trying to start the tutorial while in a room opens the leave-room confirmation instead of starting immediately
    store.restartTutorial();
    expect(store.getState().tutorialLeaveRoomPrompt).toBe(true);
    expect(store.getState().tutorial.active).toBe(false);
    expect(leaveCalls).toBe(0);

    // Canceling closes the prompt without leaving the room or starting the tutorial
    store.cancelTutorialLeaveRoomPrompt();
    expect(store.getState().tutorialLeaveRoomPrompt).toBe(false);
    expect(store.getState().activeRoom).not.toBeNull();
    expect(store.getState().tutorial.active).toBe(false);

    // Confirming leaves the room and auto-launches the tutorial
    store.restartTutorial();
    expect(store.getState().tutorialLeaveRoomPrompt).toBe(true);
    await store.confirmLeaveRoomForTutorial();
    expect(leaveCalls).toBe(1);
    expect(store.getState().activeRoom).toBeNull();
    expect(store.getState().tutorialLeaveRoomPrompt).toBe(false);
    expect(store.getState().tutorial.active).toBe(true);
    expect(store.getState().tutorial.step).toBe('choose_method');
    expect(store.getState().menuCollapsed).toBe(true);

    // After leaving the room, Clubhouse/Solo/Designer tabs work normally again
    store.setActiveTab('solo');
    expect(store.getState().activeTab).toBe('solo');
    store.setActiveTab('designer');
    expect(store.getState().activeTab).toBe('designer');
    store.setActiveTab('home');
    expect(store.getState().activeTab).toBe('home');
  });
});
