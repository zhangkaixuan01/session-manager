import React from 'react'
import ReactDOM from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from './App'
import { WorkspaceRecovery } from './terminal/workspace/WorkspaceRecovery'
import { applyTheme, loadTheme } from './theme'
import './assets/main.css'

// 渲染前同步主题，避免深浅色闪烁
applyTheme(loadTheme(), false)

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      staleTime: 30 * 1000
    }
  }
})

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <WorkspaceRecovery>
        <App />
      </WorkspaceRecovery>
    </QueryClientProvider>
  </React.StrictMode>
)
