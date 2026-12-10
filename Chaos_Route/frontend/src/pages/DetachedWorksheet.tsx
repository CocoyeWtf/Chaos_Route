/* Feuille de travail détachée (#134 / #139) / Detached driver worksheet.

   Gaetan : « Il faudrait que la feuille de travail soit détachable comme la
   carte. Cela nous permettra de voir tous les PDV d'un tour. » Même page,
   sans le menu ni l'en-tête de l'application, dans une fenêtre plein écran
   qu'on peut poser sur un second écran. */

import { useEffect } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useAppStore } from '../stores/useAppStore'
import DriverWorksheet from './DriverWorksheet'

export default function DetachedWorksheet() {
  const [searchParams] = useSearchParams()
  const themeParam = searchParams.get('theme') || 'dark'
  const { setSelectedRegion } = useAppStore()

  useEffect(() => {
    document.documentElement.classList.toggle('light', themeParam === 'light')
    document.title = 'Chaos Route — Feuille de travail'
  }, [themeParam])

  useEffect(() => {
    const regionId = searchParams.get('regionId')
    if (regionId) setSelectedRegion(Number(regionId))
  }, [searchParams, setSelectedRegion])

  return (
    <div style={{ width: '100vw', minHeight: '100vh', backgroundColor: 'var(--bg-primary)' }}>
      <DriverWorksheet detached />
    </div>
  )
}
