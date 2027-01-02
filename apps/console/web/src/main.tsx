import { createRoot } from 'react-dom/client'
// the order of the rules: the console's own styles come last and win. Said here, because the screens are loaded later
import './operate.css'
import '@xyflow/react/dist/style.css'
import './starting.css'
import './styles.css'
import { App } from './App'
import { getTheme, showTheme } from './theme'

// before the first paint, so the loader has the colours the console will have
showTheme(getTheme())
createRoot(document.getElementById('root')!).render(<App />)
