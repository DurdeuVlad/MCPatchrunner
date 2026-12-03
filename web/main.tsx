import { createRoot } from 'react-dom/client';
import { Dashboard } from './Dashboard';
import { createApi } from './api';
import './style.css';
const root = document.getElementById('root');
if (!root) throw new Error('Missing root');
createRoot(root).render(<Dashboard api={createApi()} />);
