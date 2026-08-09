import { useEffect, useRef } from 'react'
import { audioEngine } from '../lib/audio-engine'

interface AudioVisualizerProps {
  isPlaying: boolean
  mode?: 'none' | 'bars' | 'wave' | 'aura'
  className?: string
}

export function AudioVisualizer({
  isPlaying,
  mode = 'bars',
  className = '',
}: AudioVisualizerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const animFrameRef = useRef<number | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let active = true

    const render = () => {
      if (!active) return

      const width = canvas.width
      const height = canvas.height
      ctx.clearRect(0, 0, width, height)

      if (mode === 'none') return

      const binCount = audioEngine.getFrequencyBinCount()
      const dataArray = new Uint8Array(binCount)

      if (isPlaying) {
        audioEngine.getFrequencyData(dataArray)
      }

      if (mode === 'bars') {
        const barCount = 32
        const barWidth = (width / barCount) * 0.7
        const gap = (width / barCount) * 0.3

        const gradient = ctx.createLinearGradient(0, height, 0, 0)
        gradient.addColorStop(0, 'rgba(108, 140, 255, 0.2)')
        gradient.addColorStop(0.5, 'rgba(167, 139, 250, 0.8)')
        gradient.addColorStop(1, 'rgba(251, 113, 133, 1)')

        for (let i = 0; i < barCount; i++) {
          const val = dataArray[i % dataArray.length] || 0
          const barHeight = Math.max(4, (val / 255) * (height * 0.85))
          const x = i * (barWidth + gap) + gap / 2
          const y = height - barHeight

          ctx.fillStyle = gradient
          ctx.beginPath()
          ctx.roundRect(x, y, barWidth, barHeight, [3, 3, 0, 0])
          ctx.fill()
        }
      } else if (mode === 'wave') {
        ctx.beginPath()
        ctx.lineWidth = 2.5
        const gradient = ctx.createLinearGradient(0, 0, width, 0)
        gradient.addColorStop(0, '#6c8cff')
        gradient.addColorStop(0.5, '#a78bfa')
        gradient.addColorStop(1, '#fb7185')
        ctx.strokeStyle = gradient

        const sliceWidth = width / (dataArray.length - 1)
        let x = 0

        for (let i = 0; i < dataArray.length; i++) {
          const v = dataArray[i] / 255.0
          const y = height - v * (height * 0.8)

          if (i === 0) {
            ctx.moveTo(x, y)
          } else {
            ctx.lineTo(x, y)
          }
          x += sliceWidth
        }
        ctx.stroke()
      } else if (mode === 'aura') {
        // Soft pulsing aura circle
        let sum = 0
        for (let i = 0; i < dataArray.length; i++) {
          sum += dataArray[i]
        }
        const avg = sum / dataArray.length
        const radius = (avg / 255) * (Math.min(width, height) * 0.4) + 20

        const grad = ctx.createRadialGradient(
          width / 2,
          height / 2,
          5,
          width / 2,
          height / 2,
          radius,
        )
        grad.addColorStop(0, 'rgba(167, 139, 250, 0.8)')
        grad.addColorStop(0.6, 'rgba(108, 140, 255, 0.4)')
        grad.addColorStop(1, 'rgba(108, 140, 255, 0)')

        ctx.fillStyle = grad
        ctx.beginPath()
        ctx.arc(width / 2, height / 2, radius, 0, Math.PI * 2)
        ctx.fill()
      }

      if (isPlaying) {
        animFrameRef.current = requestAnimationFrame(render)
      }
    }

    // Set canvas dimensions
    const updateSize = () => {
      if (!canvas) return
      const rect = canvas.getBoundingClientRect()
      canvas.width = rect.width * (window.devicePixelRatio || 1)
      canvas.height = rect.height * (window.devicePixelRatio || 1)
    }

    updateSize()
    render()

    window.addEventListener('resize', updateSize)

    return () => {
      active = false
      window.removeEventListener('resize', updateSize)
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current)
      }
    }
  }, [isPlaying, mode])

  return (
    <canvas
      ref={canvasRef}
      className={`audio-visualizer-canvas ${className}`}
      aria-hidden
    />
  )
}
