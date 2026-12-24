import { createRoot } from 'react-dom/client'
// the order of the rules: the console's own styles come last and win. Said here, because the screens are loaded later
import './operate.css'
import '@xyflow/react/dist/style.css'
import './styles.css'
import { App } from './App'

createRoot(document.getElementById('root')!).render(<App />)
