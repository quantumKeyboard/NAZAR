import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { DroneUplinkPage } from './components/DroneUplinkPage';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('#root element missing from index.html');

const isDronePage = window.location.pathname.replace(/\/+$/, '') === '/drone';

createRoot(root).render(<StrictMode>{isDronePage ? <DroneUplinkPage /> : <App />}</StrictMode>);
