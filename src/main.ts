import './lib/platformGlobal';
import { mount } from 'svelte';
import { defineBrandIcons } from '@3pino/ui-kit-web/brandIcons';
import { startDropGuard } from '@3pino/app-kit-web/core/dropGuard';
import './app.css';
import App from './App.svelte';
import { startHaptics } from './lib/haptics.svelte';
import { startUiTrace } from './lib/uiTrace';
import { shareVideoSound } from './lib/videoSound';

startUiTrace();
defineBrandIcons();
startHaptics();
// Prevent Linux WebKitGTK from navigating to dropped file URIs (e.g. own icon drags).
startDropGuard();
// Outside the app (a plain browser) there is nothing to share with
void shareVideoSound().catch(() => {});

const app = mount(App, { target: document.getElementById('app')! });

export default app;
