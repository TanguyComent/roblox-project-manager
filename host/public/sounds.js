// Sons du chat et de la bibliotheque : un seul son joue a la fois. Dans le chat : publication sur Roblox, ajout a la bibliotheque. Le lecteur est celui du navigateur.
// Amelioration progressive : aucun gestionnaire en ligne (CSP stricte), tout passe par des attributs data-sound-*.
(() => {
  const app = document.getElementById('chat-app')
  const csrf = app ? app.dataset.csrf || '' : ''

  document.addEventListener('play', (e) => {
    for (const a of document.querySelectorAll('audio[data-sound-player]')) if (a !== e.target) a.pause()
  }, true)

  document.addEventListener('click', async (e) => {
    const btn = e.target instanceof Element ? e.target.closest('[data-sound-publish], [data-sound-keep]') : null
    if (!btn || btn.disabled) return
    const keep = btn.dataset.soundKeep
    const id = keep || btn.dataset.soundPublish
    const label = btn.textContent
    btn.disabled = true
    btn.textContent = keep ? 'Ajout…' : 'Envoi…'
    // le message peut etre remplace pendant l'envoi (reponse en cours) : la carte est recherchee au moment d'ecrire
    const show = (write, part) => { for (const s of document.querySelectorAll('.sound-card[data-sound="' + id + '"] [data-sound-' + (part || 'state') + ']')) write(s) }
    try {
      const r = await fetch('/sounds/' + id + (keep ? '/keep' : '/publish'), { method: 'POST', body: new URLSearchParams({ csrf }), headers: { Accept: 'application/json' }, credentials: 'same-origin' })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(j.error || (keep ? 'Ajout impossible.' : 'Publication impossible.'))
      show((s) => { s.innerHTML = j.html }, keep ? 'kept' : 'state')
      if (j.kept) show((s) => { s.innerHTML = j.kept }, 'kept')
    } catch (err) {
      btn.disabled = false
      btn.textContent = label
      show((s) => {
        let m = s.querySelector('.warn-text')
        if (!m) { m = document.createElement('span'); m.className = 'warn-text'; s.prepend(m, ' ') }
        m.textContent = err instanceof Error ? err.message : 'Publication impossible.'
      })
    }
  })
})()
