import './lib/platformGlobal';
import { mount } from 'svelte';
import { defineBrandIcons } from '@3pino/ui-kit-web/brandIcons';
import './app.css';
import App from './App.svelte';

defineBrandIcons();

const app = mount(App, { target: document.getElementById('app')! });

export default app;
