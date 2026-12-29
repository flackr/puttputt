import type { StorageLike } from '../core/settings.ts';
import type { PlatformKind } from '../core/types.ts';
import type { AppUiState } from './store.ts';

export type TutorialStepId =
  | 'choose_method'
  | 'enter_vr'
  | 'enter_putting'
  | 'aiming'
  | 'swinging'
  | 'hole_overview'
  | 'pan_overview'
  | 'controls_guide'
  | 'solo'
  | 'multiplayer'
  | 'settings'
  | 'vr_swing'
  | 'vr_reset_ball'
  | 'vr_menu_button'
  | 'vr_close_menu'
  | 'vr_move'
  | 'vr_lobby_signin'
  | 'vr_settings'
  | 'voice_chat';

export type TutorialPuttingMethod =
  | 'desktop_classic'
  | 'desktop_walk'
  | 'mobile_touch'
  | 'mobile_motion'
  | 'vr_headset';

export type TutorialActionSignal =
  | 'aim'
  | 'swing'
  | 'overview'
  | 'pan_overview'
  | 'vr_reset_ball'
  | 'vr_menu_open'
  | 'vr_menu_close';

export type TutorialCardPlacement =
  | 'center'
  | 'bottom-clear-top'
  | 'top-clear-bottom'
  | 'clear-menu';

export interface TutorialState {
  active: boolean;
  step: TutorialStepId | null;
  puttingMethod: TutorialPuttingMethod;
  completed: boolean;
  skipped: boolean;
  voiceTipSeen: boolean;
  controlsGuideCollapsed: boolean;
  controlsGuideOpenedInStep?: boolean;
}

export interface PersistedTutorialProgress {
  completed: boolean;
  skipped: boolean;
  voiceTipSeen: boolean;
  puttingMethod?: TutorialPuttingMethod;
  controlsGuideCollapsed?: boolean;
}

export const FLAT_ONBOARDING_STEPS: readonly TutorialStepId[] = [
  'choose_method',
  'enter_putting',
  'aiming',
  'swinging',
  'hole_overview',
  'pan_overview',
  'controls_guide',
  'solo',
  'multiplayer',
  'settings',
];

export const VR_ONBOARDING_STEPS: readonly TutorialStepId[] = [
  'choose_method',
  'enter_vr',
  'vr_swing',
  'vr_reset_ball',
  'vr_menu_button',
  'vr_close_menu',
  'vr_move',
  'vr_lobby_signin',
  'vr_settings',
];

const TUTORIAL_STORAGE_KEY = 'puttputt:tutorial:v1';

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Storage unavailable (private mode / headless Node)
  }
  return null;
}

export function defaultPuttingMethodForPlatform(
  platform: PlatformKind,
  mobileSwingMode: 'touch' | 'motion' = 'touch'
): TutorialPuttingMethod {
  if (platform === 'vr') return 'vr_headset';
  if (platform === 'mobile') {
    return mobileSwingMode === 'motion' ? 'mobile_motion' : 'mobile_touch';
  }
  return 'desktop_classic';
}

export function loadTutorialProgress(
  storage: StorageLike | null = getDefaultStorage()
): PersistedTutorialProgress {
  if (!storage) {
    return { completed: false, skipped: false, voiceTipSeen: false };
  }
  try {
    const raw = storage.getItem(TUTORIAL_STORAGE_KEY);
    if (!raw) {
      return { completed: false, skipped: false, voiceTipSeen: false };
    }
    const parsed = JSON.parse(raw) as Partial<PersistedTutorialProgress>;
    const method =
      parsed.puttingMethod === 'desktop_classic' ||
      parsed.puttingMethod === 'desktop_walk' ||
      parsed.puttingMethod === 'mobile_touch' ||
      parsed.puttingMethod === 'mobile_motion' ||
      parsed.puttingMethod === 'vr_headset'
        ? parsed.puttingMethod
        : undefined;
    return {
      completed: Boolean(parsed.completed),
      skipped: Boolean(parsed.skipped),
      voiceTipSeen: Boolean(parsed.voiceTipSeen),
      puttingMethod: method,
      controlsGuideCollapsed:
        typeof parsed.controlsGuideCollapsed === 'boolean'
          ? parsed.controlsGuideCollapsed
          : undefined,
    };
  } catch {
    return { completed: false, skipped: false, voiceTipSeen: false };
  }
}

export function saveTutorialProgress(
  state: TutorialState,
  storage: StorageLike | null = getDefaultStorage()
): void {
  if (!storage) return;
  try {
    const payload: PersistedTutorialProgress = {
      completed: state.completed,
      skipped: state.skipped,
      voiceTipSeen: state.voiceTipSeen,
      puttingMethod: state.puttingMethod,
      controlsGuideCollapsed: state.controlsGuideCollapsed,
    };
    storage.setItem(TUTORIAL_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore quota / security errors
  }
}

export function createInitialTutorialState(
  platform: PlatformKind,
  mobileSwingMode: 'touch' | 'motion' = 'touch',
  storage: StorageLike | null = getDefaultStorage()
): TutorialState {
  const persisted = loadTutorialProgress(storage);
  const puttingMethod =
    persisted.puttingMethod ??
    defaultPuttingMethodForPlatform(platform, mobileSwingMode);
  // Default hidden (collapsed) so the viewport stays clean, especially on mobile;
  // the onboarding tutorial teaches players how to open and hide it anytime.
  const controlsGuideCollapsed = persisted.controlsGuideCollapsed ?? true;

  // Start inactive so first-time users land cleanly on the open Clubhouse menu,
  // where a prominent "Start Interactive Tutorial" card invites them to opt in.
  return {
    active: false,
    step: null,
    puttingMethod,
    completed: persisted.completed,
    skipped: persisted.skipped,
    voiceTipSeen: persisted.voiceTipSeen,
    controlsGuideCollapsed,
  };
}

export function getStepSequenceForMethod(
  method: TutorialPuttingMethod
): readonly TutorialStepId[] {
  return method === 'vr_headset' ? VR_ONBOARDING_STEPS : FLAT_ONBOARDING_STEPS;
}

export function getNextOnboardingStep(
  step: TutorialStepId,
  method: TutorialPuttingMethod
): TutorialStepId | null {
  const seq = getStepSequenceForMethod(method);
  const idx = seq.indexOf(step);
  if (idx < 0 || idx >= seq.length - 1) return null;
  return seq[idx + 1];
}

export interface TutorialChoiceOption {
  method: TutorialPuttingMethod;
  title: string;
  desc: string;
}

export interface TutorialStepView {
  step: TutorialStepId;
  stepNumber: number;
  totalSteps: number;
  badge: string;
  title: string;
  body: string;
  actionHint?: string;
  kind: 'choice' | 'try' | 'confirm';
  placement: TutorialCardPlacement;
  choices?: TutorialChoiceOption[];
  confirmLabel?: string;
  /** Optional spotlight target ID so DomUiController can highlight the relevant button/tab */
  spotlight?:
    | 'putt_btn'
    | 'walk_btn'
    | 'overview_btn'
    | 'menu_btn'
    | 'tab_solo'
    | 'tab_multiplayer'
    | 'tab_settings'
    | 'voice_btn'
    | 'vr_btn'
    | 'enable_motion_btn'
    | 'controls_btn'
    | 'controls_close_btn';
}

export function getTutorialStepView(
  state: AppUiState
): TutorialStepView | null {
  const tut = state.tutorial;
  if (!tut.active || !tut.step) return null;

  const seq = getStepSequenceForMethod(tut.puttingMethod);
  const totalSteps = seq.length;
  const idx = seq.indexOf(tut.step);
  const stepNumber = idx >= 0 ? idx + 1 : 0;
  const isMobile = state.platform === 'mobile';
  const method = tut.puttingMethod;

  switch (tut.step) {
    case 'choose_method': {
      const choices: TutorialChoiceOption[] = isMobile
        ? [
            {
              method: 'mobile_touch',
              title: '👆 Touch Swipe',
              desc: 'Drag to aim, then swipe up on the putting pad.',
            },
            {
              method: 'mobile_motion',
              title: '📱 Phone Swing (Magic Window)',
              desc: 'Hold to arm and physically swing your phone like a putter.',
            },
          ]
        : [
            {
              method: 'desktop_classic',
              title: '⛳ Classic Putt (Mouse)',
              desc: 'Camera behind ball — pull back & push mouse forward to putt.',
            },
            {
              method: 'desktop_walk',
              title: '🚶 Walk Mode (First-Person)',
              desc: 'Walk around with WASD, press E at your ball & swing left/right.',
            },
          ];

      if (state.xrSupported) {
        choices.push({
          method: 'vr_headset',
          title: '🥽 VR Headset',
          desc: 'Enter VR now and continue the tutorial inside your headset.',
        });
      }

      return {
        step: 'choose_method',
        stepNumber,
        totalSteps,
        badge: `Step ${stepNumber} of ${totalSteps}`,
        title: 'Welcome to PuttPutt! Choose How to Play',
        body: isMobile
          ? 'Pick how you want to putt on your device. You can switch anytime later.'
          : 'Pick your preferred way to play. You can switch freely between modes at any time.',
        kind: 'choice',
        placement: 'center',
        choices,
      };
    }

    case 'enter_vr':
      return {
        step: 'enter_vr',
        stepNumber,
        totalSteps,
        badge: `Step ${stepNumber} of ${totalSteps}`,
        title: 'Enter VR to Continue',
        body: 'Tap 🥽 VR in the top bar to put on your headset and continue the tutorial inside VR. Note: if you want to sign in to Lobby for multiplayer, browser login popups open on this 2D screen (you can sign in first or exit VR later).',
        actionHint: 'Tap 🥽 VR in the top bar to enter VR',
        kind: 'try',
        placement: 'bottom-clear-top',
        spotlight: 'vr_btn',
      };

    case 'enter_putting': {
      if (method === 'desktop_walk') {
        const inWalk = state.putting.walkMode;
        return {
          step: 'enter_putting',
          stepNumber,
          totalSteps,
          badge: `Step ${stepNumber} of ${totalSteps}`,
          title: inWalk
            ? 'Step Up to Your Ball & Press E'
            : 'Enter Walk Mode (W)',
          body: inWalk
            ? 'Walk up to your ball with WASD (or press R to snap right beside it), then press E to address your ball and start putting.'
            : 'Click Walk (W) in the top bar or press W to walk around the course in first-person.',
          actionHint: inWalk
            ? 'Press R then E near your ball to continue'
            : 'Click Walk (W) or press W',
          kind: 'try',
          placement: 'bottom-clear-top',
          spotlight: 'walk_btn',
        };
      }
      if (method === 'mobile_motion') {
        if (!state.putting.active) {
          return {
            step: 'enter_putting',
            stepNumber,
            totalSteps,
            badge: `Step ${stepNumber} of ${totalSteps}`,
            title: 'Open Phone Swing Putting',
            body: 'Tap ☰ in the top-right and choose ⛳ Putt to step up to your ball.',
            actionHint: 'Tap ☰ → ⛳ Putt above to continue',
            kind: 'try',
            placement: 'bottom-clear-top',
            spotlight: 'putt_btn',
          };
        }
        if (state.putting.motionPermission === 'unknown') {
          return {
            step: 'enter_putting',
            stepNumber,
            totalSteps,
            badge: `Step ${stepNumber} of ${totalSteps}`,
            title: 'Enable Magic Window Sensors',
            body: 'Tap Enable Phone Motion Sensors below (and allow motion access if prompted) so your phone can track your swing and aim in Magic Window mode.',
            actionHint: 'Tap Enable Phone Motion Sensors below to continue',
            kind: 'try',
            placement: 'top-clear-bottom',
            spotlight: 'enable_motion_btn',
          };
        }
        return {
          step: 'enter_putting',
          stepNumber,
          totalSteps,
          badge: `Step ${stepNumber} of ${totalSteps}`,
          title: 'Motion Sensors Unavailable',
          body: 'Phone motion sensors were denied or are unavailable in this browser. Tap Touch below to putt with swipe controls instead, or tap Next → to continue.',
          actionHint: 'Switch to Touch mode or tap Next →',
          kind: 'try',
          placement: 'top-clear-bottom',
        };
      }
      if (method === 'mobile_touch') {
        return {
          step: 'enter_putting',
          stepNumber,
          totalSteps,
          badge: `Step ${stepNumber} of ${totalSteps}`,
          title: 'Enter Putting View',
          body: 'Tap ☰ in the top-right and choose ⛳ Putt to step behind your ball and open the swipe pad.',
          actionHint: 'Tap ☰ → ⛳ Putt above to continue',
          kind: 'try',
          placement: 'bottom-clear-top',
          spotlight: 'putt_btn',
        };
      }
      return {
        step: 'enter_putting',
        stepNumber,
        totalSteps,
        badge: `Step ${stepNumber} of ${totalSteps}`,
        title: 'Enter Putting View (P)',
        body: 'Click ⛳ Putt (P) in the top bar (or press P) to line up behind your ball on the practice green.',
        actionHint: 'Click ⛳ Putt (P) or press P to continue',
        kind: 'try',
        placement: 'bottom-clear-top',
        spotlight: 'putt_btn',
      };
    }

    case 'aiming': {
      if (method === 'desktop_walk') {
        return {
          step: 'aiming',
          stepNumber,
          totalSteps,
          badge: `Step ${stepNumber} of ${totalSteps}`,
          title: 'Aim & Peek Toward the Cup',
          body: 'While standing over your ball, press W / S or right-click & drag to adjust your aim angle, and hold Q to peek up toward the hole.',
          actionHint: 'Adjust your aim (W/S or right-click & drag) or hold Q',
          kind: 'try',
          placement: 'top-clear-bottom',
        };
      }
      if (method === 'mobile_motion') {
        return {
          step: 'aiming',
          stepNumber,
          totalSteps,
          badge: `Step ${stepNumber} of ${totalSteps}`,
          title: 'Aim With Your Phone',
          body: 'Turn horizontally with your phone (or tap ◀ Aim / Aim ▶ below) to line up your putter face. Tilt up anytime to look at the cup.',
          actionHint: 'Turn your aim or tap ◀ Aim / Aim ▶',
          kind: 'try',
          placement: 'top-clear-bottom',
        };
      }
      if (method === 'mobile_touch') {
        return {
          step: 'aiming',
          stepNumber,
          totalSteps,
          badge: `Step ${stepNumber} of ${totalSteps}`,
          title: 'Aim Your Putt',
          body: 'Drag anywhere outside the swipe pad to rotate your aim around the ball.',
          actionHint: 'Drag outside the pad to aim',
          kind: 'try',
          placement: 'top-clear-bottom',
        };
      }
      const touchpadFriendly = state.settings.touchpadFriendly;
      return {
        step: 'aiming',
        stepNumber,
        totalSteps,
        badge: `Step ${stepNumber} of ${totalSteps}`,
        title: 'Aim Your Shot',
        body: touchpadFriendly
          ? 'Click & drag anywhere (or press A / D) to rotate your aim around the ball. Click without moving to stay locked until a second click.'
          : 'Right-click & drag anywhere (or press A / D) to rotate your aim around the ball. Right-click without moving to stay locked until a second click.',
        actionHint: touchpadFriendly
          ? 'Click & drag anywhere or press A / D to aim'
          : 'Right-click & drag or press A / D to aim',
        kind: 'try',
        placement: 'top-clear-bottom',
      };
    }

    case 'swinging': {
      if (method === 'desktop_walk') {
        return {
          step: 'swinging',
          stepNumber,
          totalSteps,
          badge: `Step ${stepNumber} of ${totalSteps}`,
          title: 'Swing Left / Right to Putt',
          body: 'Click (or hold Left-Click) and swing the mouse smoothly left and right through the ball — your speed controls shot power!',
          actionHint: 'Hit the ball to continue',
          kind: 'try',
          placement: 'top-clear-bottom',
        };
      }
      if (method === 'mobile_motion') {
        return {
          step: 'swinging',
          stepNumber,
          totalSteps,
          badge: `Step ${stepNumber} of ${totalSteps}`,
          title: 'Hold ARM & Swing Your Phone',
          body: 'Press and hold the ARM button at the bottom, pull back gently, and swing your phone smoothly toward the hole to putt!',
          actionHint: 'Strike the ball to continue',
          kind: 'try',
          placement: 'top-clear-bottom',
        };
      }
      if (method === 'mobile_touch') {
        return {
          step: 'swinging',
          stepNumber,
          totalSteps,
          badge: `Step ${stepNumber} of ${totalSteps}`,
          title: 'Swipe Up to Putt',
          body: 'Swipe upward on the dashed putting pad at the bottom — swipe speed controls power and angle controls direction.',
          actionHint: 'Swipe on the pad to hit the ball',
          kind: 'try',
          placement: 'top-clear-bottom',
        };
      }
      const touchpadFriendly = state.settings.touchpadFriendly;
      return {
        step: 'swinging',
        stepNumber,
        totalSteps,
        badge: `Step ${stepNumber} of ${totalSteps}`,
        title: 'Swing to Putt',
        body: touchpadFriendly
          ? 'Click or drag inside the PUTT button at the bottom, pull back slightly, and push the mouse forward smoothly through the ball. Your swing speed determines shot power!'
          : 'Left-click or drag anywhere on the screen, pull back slightly, and push the mouse forward smoothly through the ball. Your swing speed determines shot power!',
        actionHint: 'Strike the ball to continue',
        kind: 'try',
        placement: 'top-clear-bottom',
      };
    }

    case 'hole_overview':
      return {
        step: 'hole_overview',
        stepNumber,
        totalSteps,
        badge: `Step ${stepNumber} of ${totalSteps}`,
        title: 'Switch to Hole Overview',
        body: isMobile
          ? 'Tap ☰ in the top-right and choose 🗺 Island / Hole to zoom out above the green and inspect slopes and hazards.'
          : 'Press H (or click Island / Hole in the top bar) to zoom out above the course and inspect the entire hole.',
        actionHint: isMobile
          ? 'Tap ☰ → 🗺 Island / Hole above'
          : 'Press H or click Island / Hole above',
        kind: 'try',
        placement: 'bottom-clear-top',
        spotlight: 'overview_btn',
      };

    case 'pan_overview':
      return {
        step: 'pan_overview',
        stepNumber,
        totalSteps,
        badge: `Step ${stepNumber} of ${totalSteps}`,
        title: 'Pan & Orbit Around the Hole',
        body: isMobile
          ? 'Drag across the screen to look around the hole and inspect different angles. You can tap ☰ → ⛳ Putt anytime to return to your ball.'
          : 'Left-click & drag to pan across the course, right-click & drag to orbit around, and scroll to zoom in or out.',
        actionHint: isMobile
          ? 'Drag across the scene to look around'
          : 'Try left-click & drag to pan (or right-click & drag to orbit)',
        kind: 'try',
        placement: 'top-clear-bottom',
      };

    case 'controls_guide': {
      const isOpen = !tut.controlsGuideCollapsed;
      if (!isOpen) {
        return {
          step: 'controls_guide',
          stepNumber,
          totalSteps,
          badge: `Step ${stepNumber} of ${totalSteps}`,
          title: 'Open the Controls Guide',
          body: isMobile
            ? 'The Controls overlay starts hidden so it stays out of your way. Tap the highlighted ? button in the top bar anytime to see every control for your current mode.'
            : 'The Controls overlay starts hidden to keep your view clean. Click the highlighted Controls pill in the bottom-left corner anytime to see every shortcut for your current mode.',
          actionHint: isMobile
            ? 'Tap ? in the top bar to open Controls'
            : 'Click Controls in the bottom-left to open it',
          kind: 'try',
          placement: isMobile ? 'bottom-clear-top' : 'top-clear-bottom',
          spotlight: 'controls_btn',
        };
      }
      return {
        step: 'controls_guide',
        stepNumber,
        totalSteps,
        badge: `Step ${stepNumber} of ${totalSteps}`,
        title: 'Hide the Controls Guide',
        body: 'Nice! This reference automatically updates for Putting, Hole View, Walk Mode, and the Course Designer. Tap its close button (▾) now to hide it out of your way.',
        actionHint: 'Tap ▾ on the Controls panel to hide it',
        kind: 'try',
        placement: isMobile ? 'bottom-clear-top' : 'top-clear-bottom',
        spotlight: 'controls_close_btn',
      };
    }

    case 'solo': {
      const onSolo = !state.menuCollapsed && state.activeTab === 'solo';
      return {
        step: 'solo',
        stepNumber,
        totalSteps,
        badge: `Step ${stepNumber} of ${totalSteps}`,
        title: onSolo ? 'Play Solo Courses Anytime' : 'Open the Solo Tab',
        body: onSolo
          ? 'Here in Solo Play you can pick from Official courses, Featured courses, or your own Course Designer creations — works 100% offline!'
          : state.menuCollapsed
            ? isMobile
              ? 'Tap ☰ → Open Menu in the top-right, then tap the Solo tab to browse Official, Featured, and Custom courses.'
              : 'Click Menu in the top-right bar, then click the Solo tab to browse Official, Featured, and Custom courses.'
            : 'Click the highlighted Solo tab in the menu to see where Official, Featured, and Custom courses live — works 100% offline!',
        actionHint: onSolo
          ? undefined
          : state.menuCollapsed
            ? isMobile
              ? 'Tap ☰ → Open Menu, then tap Solo'
              : 'Click Menu above, then click Solo'
            : 'Click the Solo tab in the menu',
        kind: onSolo ? 'confirm' : 'try',
        placement: state.menuCollapsed ? 'bottom-clear-top' : 'clear-menu',
        confirmLabel: onSolo ? 'Got it' : 'Next →',
        spotlight: state.menuCollapsed
          ? 'menu_btn'
          : onSolo
            ? undefined
            : 'tab_solo',
      };
    }

    case 'multiplayer': {
      const onMp = !state.menuCollapsed && state.activeTab === 'multiplayer';
      return {
        step: 'multiplayer',
        stepNumber,
        totalSteps,
        badge: `Step ${stepNumber} of ${totalSteps}`,
        title: onMp
          ? 'Multiplayer Rooms & Lobby'
          : 'Open the Multiplayer Tab',
        body: onMp
          ? 'Here you can sign in via Lobby to browse public rooms, join a friend by Room Code, or host Turn-Based or Simultaneous rounds (with optional ball collisions). No sign-in required right now!'
          : state.menuCollapsed
            ? isMobile
              ? 'Tap ☰ → Open Menu in the top-right, then tap the Multiplayer tab to see where Lobby sign-in and rooms live.'
              : 'Click Menu in the top-right bar, then click the Multiplayer tab to see where Lobby sign-in and rooms live.'
            : 'Click the highlighted Multiplayer tab in the menu to see where Lobby sign-in, Room Codes, and room hosting live. No sign-in required right now!',
        actionHint: onMp
          ? undefined
          : state.menuCollapsed
            ? isMobile
              ? 'Tap ☰ → Open Menu, then tap Multiplayer'
              : 'Click Menu above, then click Multiplayer'
            : 'Click the Multiplayer tab in the menu',
        kind: onMp ? 'confirm' : 'try',
        placement: state.menuCollapsed ? 'bottom-clear-top' : 'clear-menu',
        confirmLabel: onMp ? 'Got it' : 'Next →',
        spotlight: state.menuCollapsed
          ? 'menu_btn'
          : onMp
            ? undefined
            : 'tab_multiplayer',
      };
    }

    case 'settings': {
      const onSettings = !state.menuCollapsed && state.activeTab === 'settings';
      return {
        step: 'settings',
        stepNumber,
        totalSteps,
        badge: `Step ${stepNumber} of ${totalSteps}`,
        title: onSettings
          ? 'Customize Controls, Camera & Audio'
          : 'Open the Settings Tab',
        body: onSettings
          ? 'Here you can tune handedness, mouse/motion sensitivity, Follow Ball camera, graphics quality, ball color, and voice chat mic settings. You can replay this tutorial anytime from Settings → Controls.'
          : state.menuCollapsed
            ? isMobile
              ? 'Tap ☰ → Open Menu in the top-right, then tap the Settings tab to find controls, camera, graphics, and audio options.'
              : 'Click Menu in the top-right bar, then click the Settings tab to find controls, camera, graphics, and audio options.'
            : 'Click the highlighted Settings tab in the menu to see where handedness, sensitivity, camera, graphics, and audio controls live.',
        actionHint: onSettings
          ? undefined
          : state.menuCollapsed
            ? isMobile
              ? 'Tap ☰ → Open Menu, then tap Settings'
              : 'Click Menu above, then click Settings'
            : 'Click the Settings tab in the menu',
        kind: onSettings ? 'confirm' : 'try',
        placement: state.menuCollapsed ? 'bottom-clear-top' : 'clear-menu',
        confirmLabel: onSettings ? 'Finish Tutorial' : 'Finish →',
        spotlight: state.menuCollapsed
          ? 'menu_btn'
          : onSettings
            ? undefined
            : 'tab_settings',
      };
    }

    // ── VR In-Headset Tutorial Steps ────────────────────────────────────────
    case 'vr_swing':
      return {
        step: 'vr_swing',
        stepNumber,
        totalSteps,
        badge: `VR Step ${stepNumber} of ${totalSteps}`,
        title: 'Putt With 1 or 2 Controllers',
        body: 'You can play comfortably with a single controller, or hold both! Pull the Trigger on either controller anytime to putt with that hand, then swing smoothly through the golf ball. If you are holding a second controller, glance at it anytime to see live game info like current hole and scores.',
        actionHint: 'Strike the ball with your putter to continue',
        kind: 'try',
        placement: 'center',
      };

    case 'vr_reset_ball':
      return {
        step: 'vr_reset_ball',
        stepNumber,
        totalSteps,
        badge: `VR Step ${stepNumber} of ${totalSteps}`,
        title: 'Reset / Snap to Ball Button (A / X)',
        body: 'Press A or X (the primary button on your controller) anytime to snap cleanly right beside your ball lined up toward the cup — great after every putt!',
        actionHint: 'Press A / X on your controller to snap to your ball',
        kind: 'try',
        placement: 'center',
      };

    case 'vr_menu_button':
      return {
        step: 'vr_menu_button',
        stepNumber,
        totalSteps,
        badge: `VR Step ${stepNumber} of ${totalSteps}`,
        title: 'Open the VR Menu (B / Y)',
        body: 'Press B or Y (the secondary button on either controller) anytime to open your Floating VR Menu for Reset (+1), Scorecard, Players & Volume, joining Voice Chat, and VR Settings.',
        actionHint: 'Press B or Y on your controller to open the VR Menu',
        kind: 'try',
        placement: 'center',
      };

    case 'vr_close_menu':
      return {
        step: 'vr_close_menu',
        stepNumber,
        totalSteps,
        badge: `VR Step ${stepNumber} of ${totalSteps}`,
        title: 'Close the VR Menu Before Continuing',
        body: 'Great! Everything from Reset (+1) and Scorecard to Voice Chat and Settings lives inside this menu. Press B or Y again (or click ✕ Close in the menu) to close the VR Menu before moving on.',
        actionHint: 'Press B or Y again to close the VR Menu',
        kind: 'try',
        placement: 'center',
      };

    case 'vr_move':
      return {
        step: 'vr_move',
        stepNumber,
        totalSteps,
        badge: `VR Step ${stepNumber} of ${totalSteps}`,
        title: 'Walk, Teleport & Start Solo Rounds',
        body: 'Use your thumbsticks to walk (or teleport) and snap/smooth turn around the hole. Point at the big Clubhouse Board in front of the green and pull Trigger to launch Solo courses anytime!',
        kind: 'confirm',
        placement: 'center',
        confirmLabel: 'Next',
      };

    case 'vr_lobby_signin':
      return {
        step: 'vr_lobby_signin',
        stepNumber,
        totalSteps,
        badge: `VR Step ${stepNumber} of ${totalSteps}`,
        title: 'Multiplayer & Signing In to Lobby',
        body: 'To play Multiplayer, use the Clubhouse Board to join or host rooms. Note: browser login popups cannot open inside VR — click Sign In on the Clubhouse Board to exit VR automatically (or press your headset System button → Exit VR), complete sign-in on the 2D screen, then tap 🥽 VR to jump back in!',
        kind: 'confirm',
        placement: 'center',
        confirmLabel: 'Got it',
      };

    case 'vr_settings':
      return {
        step: 'vr_settings',
        stepNumber,
        totalSteps,
        badge: `VR Step ${stepNumber} of ${totalSteps}`,
        title: 'Off-Hand Scores & VR Settings',
        body: 'If you are holding your second controller, look at its display anytime for in-progress game info like current hole and scores. Use the VR Menu (B/Y) or Clubhouse Board Settings tab to customize Smooth Walk vs Teleport, turning, Grip-to-Putt, and audio.',
        kind: 'confirm',
        placement: 'center',
        confirmLabel: 'Finish Tutorial',
      };

    case 'voice_chat':
      return {
        step: 'voice_chat',
        stepNumber: 0,
        totalSteps: 0,
        badge: 'Multiplayer Voice Tip',
        title: 'Voice Chat (Off by Default)',
        body: state.inXr
          ? 'Voice chat is NOT connected by default — nobody can hear you until you join. To join voice chat, press B or Y on your controller to open your VR Menu and select Join Voice (or Listen Only to hear others without a mic).'
          : 'Voice chat is NOT connected by default — nobody can hear you until you join. Click 🎙 Voice in the top bar (or open the Room tab and click Join Voice / Listen Only) whenever you want to talk or listen in 3D spatial audio.',
        kind: 'confirm',
        placement: 'bottom-clear-top',
        confirmLabel: 'Okay',
        spotlight: 'voice_btn',
      };
  }
}

export interface ControlsGuideItem {
  keys: string;
  label: string;
}

export interface ControlsGuideModel {
  icon: string;
  modeTitle: string;
  items: ControlsGuideItem[];
}

/**
 * Computes the consistent bottom-left Controls Guide for the active mode & device.
 */
export function getControlsGuideModel(state: AppUiState): ControlsGuideModel {
  const isMobile = state.platform === 'mobile';
  const p = state.putting;
  const m = state.match;
  const onCourse = m.phase === 'playing';

  if (state.mode === 'designer') {
    const snap = state.designer.snapshot;
    if (snap?.playtesting) {
      return {
        icon: '⛳',
        modeTitle: 'Playtest Mode',
        items: isMobile
          ? [
              { keys: 'Swipe Pad', label: 'Putt' },
              { keys: 'Drag', label: 'Aim' },
              { keys: '📍 Drop', label: 'Move Ball' },
              { keys: '✎ Edit', label: 'Back to Editor' },
            ]
          : [
              { keys: 'PUTT Button', label: 'Click / Drag Swing' },
              { keys: 'Click / Drag Scene', label: 'Rotate / Tilt' },
              { keys: 'A / D', label: 'Turn Aim' },
              { keys: '✎ Edit', label: 'Exit Playtest' },
            ],
      };
    }
    if (snap?.tool === 'pick_anchor') {
      return {
        icon: '📌',
        modeTitle: 'Pick Anchor Parent',
        items: [
          { keys: 'Click 3D', label: 'Set Anchor' },
          { keys: 'Esc', label: 'Cancel' },
        ],
      };
    }
    return {
      icon: '🛠',
      modeTitle: 'Course Designer',
      items: isMobile
        ? [
            { keys: 'Tap', label: 'Place / Select' },
            { keys: 'Drag', label: 'Move Handle' },
            { keys: '2-Finger', label: 'Orbit / Zoom' },
            { keys: '📍 Drop', label: 'Playtest' },
          ]
        : [
            { keys: 'Left-Click', label: 'Place / Drag' },
            { keys: 'Right-Click + Drag', label: 'Orbit' },
            { keys: 'Scroll', label: 'Zoom' },
            { keys: 'WASD', label: 'Pan' },
            { keys: 'Q / E', label: 'Rotate Obj / View' },
            { keys: 'Ctrl+Click', label: 'Add Point' },
            { keys: 'Alt+Click', label: 'Remove Point' },
            { keys: 'Shift+Click', label: 'Multi-Select' },
            { keys: 'Ctrl+Z / Y', label: 'Undo / Redo' },
          ],
    };
  }

  // Placing ball on Clubhouse green
  if (p.placingBall) {
    return {
      icon: '📍',
      modeTitle: 'Place Ball',
      items: isMobile
        ? [{ keys: 'Tap Green', label: 'Drop Ball' }]
        : [
            { keys: 'Click Green', label: 'Drop Ball' },
            { keys: 'B / Esc', label: 'Cancel' },
          ],
    };
  }

  // Desktop Walk Mode
  if (p.walkMode) {
    if (p.walkPutting) {
      return {
        icon: '⛳',
        modeTitle: 'Walk Putting',
        items: [
          { keys: 'Left-Click ←/→', label: 'Swing' },
          { keys: 'Mouse', label: 'Look' },
          { keys: 'Hold Q', label: 'Peek Hole' },
          { keys: 'W/S · Right-Click', label: 'Aim Angle' },
          { keys: 'E', label: 'Stand Up' },
          { keys: 'R', label: 'Reset View' },
        ],
      };
    }
    const items: ControlsGuideItem[] = state.pointerLocked
      ? [
          { keys: 'WASD', label: 'Walk' },
          { keys: 'Space', label: 'Hover' },
          { keys: 'E', label: p.walkNearBall ? 'Putt Now!' : 'Putt at Ball' },
          { keys: 'R', label: 'Snap to Ball' },
          { keys: 'P / H', label: 'Putt / Hole View' },
          { keys: 'Esc', label: 'Menu / Cursor' },
        ]
      : [
          { keys: 'Click 3D', label: 'Lock Look' },
          { keys: 'WASD', label: 'Walk' },
          { keys: 'E', label: 'Putt at Ball' },
          { keys: 'R', label: 'Snap to Ball' },
          { keys: 'P / H', label: 'Putt / Hole View' },
        ];
    if (onCourse) {
      items.push({ keys: 'Tab', label: 'Scorecard' });
    }
    return {
      icon: '🚶',
      modeTitle: 'Walk Mode',
      items,
    };
  }

  // Spectating / waiting for turn
  const waitingOther =
    onCourse &&
    m.isMultiplayer &&
    ((m.mode === 'turn_based' && !m.isLocalTurn && !p.sunk) ||
      (p.sunk && m.unfinishedPlayers.length > 0));
  if (p.active && waitingOther) {
    return {
      icon: '👀',
      modeTitle: 'Watching',
      items: isMobile
        ? [
            { keys: 'Drag', label: 'Orbit View' },
            { keys: '◀ / ▶', label: 'Switch Player' },
            { keys: '🗺 View', label: 'Follow / Hole' },
          ]
        : [
            { keys: 'Right-Click + Drag', label: 'Orbit View' },
            { keys: 'Scroll', label: 'Zoom' },
            { keys: 'W', label: 'Walk Mode' },
            { keys: 'Tab', label: 'Scorecard' },
          ],
    };
  }

  // Hole / Island Overview
  if (!p.active) {
    return {
      icon: '🗺',
      modeTitle: onCourse ? 'Hole Overview' : 'Clubhouse View',
      items: isMobile
        ? [
            { keys: 'Drag', label: 'Orbit / Look' },
            { keys: 'Pinch', label: 'Zoom' },
            { keys: '☰ → ⛳', label: 'Putt' },
          ]
        : [
            { keys: 'Left-Click + Drag', label: 'Pan' },
            { keys: 'Right-Click + Drag', label: 'Orbit' },
            { keys: 'Scroll', label: 'Zoom' },
            { keys: 'P / W', label: 'Putt / Walk' },
            ...(onCourse ? [{ keys: 'Tab', label: 'Scorecard' }] : []),
          ],
    };
  }

  // Mobile Putting (Touch vs Magic Window)
  if (isMobile) {
    if (state.settings.mobileSwingMode === 'motion') {
      return {
        icon: '📱',
        modeTitle: 'Phone Swing',
        items: [
          { keys: 'Hold ARM', label: 'Swing Phone' },
          { keys: 'Tilt Up', label: 'Look at Hole' },
          { keys: '◀ / ▶ Aim', label: 'Turn Aim' },
          { keys: 'Flip L/R', label: 'Switch Side' },
        ],
      };
    }
    return {
      icon: '⛳',
      modeTitle: 'Touch Putting',
      items: [
        { keys: 'Swipe Pad', label: 'Swing Putt' },
        { keys: 'Drag Screen', label: 'Aim / Orbit' },
        { keys: '☰', label: 'Views & Menu' },
      ],
    };
  }

  // Desktop Classic Putting
  const classicItems: ControlsGuideItem[] = [
    { keys: 'PUTT Button', label: 'Click / Drag Swing' },
    { keys: 'Click / Drag Scene', label: 'Rotate / Tilt' },
    { keys: 'A / D', label: 'Turn Aim' },
    { keys: 'H', label: 'Hole Overview' },
    { keys: 'W', label: 'Walk Mode' },
  ];
  if (onCourse) {
    classicItems.push({ keys: 'Tab', label: 'Scorecard' });
  } else {
    classicItems.push({ keys: 'B', label: 'Place Ball' });
  }
  return {
    icon: '⛳',
    modeTitle: 'Classic Putting',
    items: classicItems,
  };
}
