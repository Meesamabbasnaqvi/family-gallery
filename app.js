const $ = id => document.getElementById(id);
const PAGE = 40;
const MAX_BYTES = 5 * 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let sb;
let me = null;
let family = null;
let names = {};
let shown = 0;
let startSeq = 0;
let galleryReq = 0;
const renderedIds = new Set();

function say(text, isError = false) {
  const el = $('msg');
  el.textContent = text;
  el.classList.toggle('error', Boolean(text && isError));
}

function uuid() {
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Supabase returns errors instead of throwing them, so turn them into exceptions
async function run(request) {
  const { data, error } = await request;
  if (error) throw error;
  return data;
}

// Handle a form or button: block double taps and show any error
function on(el, event, fn) {
  el.addEventListener(event, async e => {
    e.preventDefault();
    const buttons = el.matches('button') ? [el] : [...el.querySelectorAll('button')];
    buttons.forEach(b => b.disabled = true);
    say('');
    try {
      await fn(e);
    } catch (err) {
      say(err?.message || 'Something went wrong.', true);
    } finally {
      buttons.forEach(b => b.disabled = false);
    }
  });
}

function resetGalleryState() {
  galleryReq++;
  shown = 0;
  renderedIds.clear();
  $('gallery').replaceChildren();
  $('more').hidden = true;
}

function showEmptyStateIfNeeded() {
  const gallery = $('gallery');
  if (!gallery.querySelector('figure') && $('more').hidden) {
    const empty = Object.assign(document.createElement('p'), {
      className: 'empty',
      textContent: 'No photos yet. Upload the first one above.'
    });
    gallery.replaceChildren(empty);
  }
}

function hideAllViews() {
  $('auth').hidden = $('profile').hidden = $('setup').hidden = $('app').hidden = true;
}

async function start(sessionOverride) {
  const seq = ++startSeq;
  hideAllViews();

  const session = sessionOverride !== undefined
    ? sessionOverride
    : (await run(sb.auth.getSession())).session;
  if (seq !== startSeq) return;

  me = session?.user || null;
  $('logout').hidden = !me;

  if (!me) {
    family = null;
    names = {};
    resetGalleryState();
    $('resend').hidden = true;
    $('auth').hidden = false;
    if (typeof location !== 'undefined' && location.protocol === 'file:') {
      say('Open this app via http://localhost or HTTPS (not file://) so sign-in and confirmation links work properly.');
    }
    return;
  }

  const profile = await run(sb.from('profiles').select('name').eq('id', me.id).maybeSingle());
  if (seq !== startSeq) return;

  if (!profile) {
    family = null;
    names = {};
    resetGalleryState();
    $('displayName').value = me.email?.split('@')[0] || '';
    $('profile').hidden = false;
    return;
  }

  const families = await run(sb.from('families').select('id, name, invite_code').limit(1));
  if (seq !== startSeq) return;

  family = families[0] || null;
  if (!family) {
    names = {};
    resetGalleryState();
    $('setup').hidden = false;
    return;
  }

  $('app').hidden = false;
  $('invite').textContent = `${family.name} — signed in as ${profile.name}. Invite code (share only with family): ${family.invite_code}`;

  const members = await run(sb.from('members').select('user_id, profiles(name)').eq('family_id', family.id));
  if (seq !== startSeq) return;

  names = Object.fromEntries(members.map(m => [m.user_id, m.profiles?.name || 'Member']));

  $('people').replaceChildren($('people').querySelector('legend'));
  let otherCount = 0;
  for (const [id, name] of Object.entries(names)) {
    if (id === me.id) continue;
    otherCount++;
    const label = document.createElement('label');
    const box = Object.assign(document.createElement('input'), { type: 'checkbox', value: id });
    label.append(box, ' ' + name);
    $('people').append(label);
  }

  const selectedOpt = $('visibility').querySelector('option[value="selected"]');
  if (selectedOpt) selectedOpt.disabled = otherCount === 0;
  if (otherCount === 0 && $('visibility').value === 'selected') {
    $('visibility').value = 'family';
  }
  $('people').hidden = $('visibility').value !== 'selected' || otherCount === 0;

  await loadGallery(true);
}

function makeUnavailableBox(text) {
  return Object.assign(document.createElement('div'), {
    className: 'broken',
    textContent: text
  });
}

function buildPhotoFigure(photo, signedUrl) {
  const figure = document.createElement('figure');

  if (signedUrl) {
    const link = Object.assign(document.createElement('a'), {
      href: signedUrl,
      target: '_blank',
      rel: 'noopener noreferrer'
    });
    const img = Object.assign(document.createElement('img'), {
      src: signedUrl,
      loading: 'lazy',
      alt: 'Family photo'
    });
    img.addEventListener('error', () => {
      link.replaceWith(makeUnavailableBox('Photo link expired or unavailable'));
    }, { once: true });
    link.append(img);
    figure.append(link);
  } else {
    figure.append(makeUnavailableBox('Photo unavailable'));
  }

  const caption = document.createElement('figcaption');
  const mine = photo.owner_id === me.id;
  const who = { private: 'Only me', family: 'Family', selected: 'Selected' }[photo.visibility] || 'Shared';
  caption.append(mine ? who : 'From ' + (names[photo.owner_id] || 'family'));

  if (mine) {
    const del = Object.assign(document.createElement('button'), {
      type: 'button',
      textContent: 'Delete',
      className: 'plain'
    });
    on(del, 'click', async () => {
      if (!confirm('Delete this photo for everyone?')) return;
      // Remove database record first so a failed delete never leaves a broken tile
      await run(sb.from('photos').delete().eq('id', photo.id));
      const { error: storageErr } = await sb.storage.from('photos').remove([photo.file_key]);
      figure.remove();
      renderedIds.delete(photo.id);
      shown = Math.max(0, shown - 1);
      showEmptyStateIfNeeded();
      if (storageErr) say('Photo removed from gallery, but storage cleanup failed: ' + storageErr.message, true);
    });
    caption.append(del);
  }

  figure.append(caption);
  return figure;
}

async function loadGallery(reset) {
  const req = ++galleryReq;
  if (reset) {
    shown = 0;
    renderedIds.clear();
    $('gallery').replaceChildren();
    $('more').hidden = true;
  }

  const photos = await run(
    sb.from('photos')
      .select('id, owner_id, file_key, visibility')
      .eq('family_id', family.id)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(shown, shown + PAGE - 1)
  );
  if (req !== galleryReq) return;

  $('more').hidden = photos.length < PAGE;
  shown += photos.length;

  if (reset && !photos.length) {
    showEmptyStateIfNeeded();
    return;
  }

  const fresh = photos.filter(p => !renderedIds.has(p.id));
  if (!fresh.length) return;

  // Temporary private links, valid for one hour
  const links = await run(sb.storage.from('photos').createSignedUrls(fresh.map(p => p.file_key), 3600));
  if (req !== galleryReq) return;

  const emptyEl = $('gallery').querySelector('.empty');
  if (emptyEl) emptyEl.remove();

  fresh.forEach((photo, i) => {
    renderedIds.add(photo.id);
    const signedUrl = links?.[i]?.signedUrl || null;
    $('gallery').append(buildPhotoFigure(photo, signedUrl));
  });
}

function toJpegBlob(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      blob => (blob ? resolve(blob) : reject(new Error('Could not encode image as JPEG.'))),
      'image/jpeg',
      quality
    );
  });
}

// Shrink to 2000px and re-save as JPEG. This also removes GPS location data.
async function shrink(file) {
  const image = await createImageBitmap(file, { imageOrientation: 'from-image' })
    .catch(() => { throw new Error(`This browser cannot read ${file.name}. Try a JPG or PNG.`); });
  try {
    const maxDim = Math.max(image.width, image.height);
    if (!maxDim) throw new Error(`${file.name} has invalid image dimensions.`);
    const scale = Math.min(1, 2000 / maxDim);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context is unavailable.');
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

    for (const quality of [0.82, 0.7, 0.55]) {
      const blob = await toJpegBlob(canvas, quality);
      if (blob.size <= MAX_BYTES) return blob;
    }
    throw new Error(`${file.name} is still over 5 MB after compression.`);
  } finally {
    image.close();
  }
}

function authRedirectOptions() {
  if (typeof location !== 'undefined' && location.protocol?.startsWith('http')) {
    return { emailRedirectTo: location.origin + location.pathname };
  }
  return undefined;
}

function bindEvents() {
  on($('auth'), 'submit', async e => {
    const login = { email: $('email').value.trim(), password: $('password').value };
    if (!login.email) throw new Error('Enter your email.');
    $('resend').hidden = true;
    if (e.submitter?.value === 'signup') {
      const options = authRedirectOptions();
      const data = await run(sb.auth.signUp(options ? { ...login, options } : login));
      if (!data.session) {
        $('resend').hidden = false;
        if (Array.isArray(data.user?.identities) && data.user.identities.length === 0) {
          return say('This email already has an account. Click "Log in", or confirm your email from your inbox/spam.');
        }
        return say('Confirmation email sent. Check your inbox (and spam), open the link, then click "Log in".');
      }
    } else {
      try {
        await run(sb.auth.signInWithPassword(login));
      } catch (err) {
        if (/email not confirmed/i.test(err?.message || '')) {
          $('resend').hidden = false;
          throw new Error('Email not confirmed yet. Check your inbox/spam or click "Resend confirmation email".');
        }
        throw err;
      }
    }
    $('auth').reset();
    await start();
  });

  on($('resend'), 'click', async () => {
    const email = $('email').value.trim();
    if (!email) throw new Error('Enter your email above first.');
    const options = authRedirectOptions();
    await run(sb.auth.resend(options ? { type: 'signup', email, options } : { type: 'signup', email }));
    say('Confirmation email resent. Check your inbox and spam folder.');
  });

  on($('profile'), 'submit', async () => {
    const name = $('displayName').value.trim();
    if (!name) throw new Error('Enter your name.');
    await run(sb.from('profiles').upsert({ id: me.id, name }));
    $('profile').reset();
    await start();
  });

  on($('logout'), 'click', async () => {
    try {
      await run(sb.auth.signOut());
    } catch {
      await sb.auth.signOut({ scope: 'local' });
    }
    await start(null);
  });

  on($('join'), 'submit', async () => {
    const code = $('code').value.trim();
    if (!UUID_RE.test(code)) throw new Error('Invite code must be a valid UUID.');
    await run(sb.rpc('join_family', { code }));
    $('join').reset();
    await start();
  });

  on($('create'), 'submit', async () => {
    const family_name = $('familyName').value.trim();
    if (!family_name) throw new Error('Enter a family name.');
    await run(sb.rpc('create_family', { family_name }));
    $('create').reset();
    await start();
  });

  on($('more'), 'click', () => loadGallery(false));

  $('visibility').addEventListener('change', e => {
    $('people').hidden = e.target.value !== 'selected';
  });

  on($('upload'), 'submit', async () => {
    const visibility = $('visibility').value;
    const chosen = [...$('people').querySelectorAll('input:checked')].map(box => box.value);
    if (visibility === 'selected' && !chosen.length) throw new Error('Choose at least one person.');

    const files = [...$('files').files];
    if (!files.length) throw new Error('Choose at least one photo.');

    let uploadedAny = false;
    try {
      for (const [i, file] of files.entries()) {
        say(`Uploading ${i + 1} of ${files.length}...`);
        const blob = await shrink(file);
        const id = uuid();
        const file_key = `${me.id}/${id}.jpg`;

        await run(sb.storage.from('photos').upload(file_key, blob, { contentType: 'image/jpeg' }));
        try {
          await run(sb.from('photos').insert({ id, family_id: family.id, file_key, visibility }));
        } catch (err) {
          await Promise.resolve(sb.storage.from('photos').remove([file_key])).catch(() => {});
          throw err;
        }

        if (visibility === 'selected') {
          try {
            await run(sb.from('photo_shares').insert(chosen.map(user_id => ({ photo_id: id, user_id }))));
          } catch (err) {
            await Promise.resolve(sb.from('photos').delete().eq('id', id)).catch(() => {});
            await Promise.resolve(sb.storage.from('photos').remove([file_key])).catch(() => {});
            throw err;
          }
        }
        uploadedAny = true;
      }

      $('upload').reset();
      $('people').hidden = true;
      say('Uploaded.');
    } finally {
      if (uploadedAny) {
        await loadGallery(true).catch(err => say(err?.message || 'Uploaded, but failed to refresh gallery.', true));
      }
    }
  });
}

function init() {
  if (typeof supabase === 'undefined' || typeof SUPABASE_URL === 'undefined' || typeof SUPABASE_KEY === 'undefined') {
    say('App configuration or Supabase library failed to load.', true);
    return;
  }

  sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
  bindEvents();

  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED') return;
    if (event === 'SIGNED_OUT') {
      if (me) start(null).catch(err => say(err?.message || 'Failed to sign out.', true));
      return;
    }
    if ((event === 'SIGNED_IN' || event === 'USER_UPDATED') && session?.user?.id !== me?.id) {
      start(session).catch(err => say(err?.message || 'Failed to load session.', true));
    }
  });

  start().catch(err => say(err?.message || 'Failed to start app.', true));
}

init();
