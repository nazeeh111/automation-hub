import React from 'react';
import {createRoot} from 'react-dom/client';
import './ui/hub.css';
import App from './ui/App.jsx';
import './ui/visualizer.css';
import './ui/themes.css';

createRoot(document.getElementById('root')).render(<App />);
