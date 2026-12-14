const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = id => document.getElementById(id);
const PAGE = 40;
let me, family, names = {}, shown = 0;

const say = text => { $('msg').textContent = text; };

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
    try { await fn(e); } catch (err) { say(err.message); }
    buttons.forEach(b => b.disabled = false);
  });
}

async function start() {
  const { session } = await run(sb.auth.getSession());
  me = session?.user;
  $('auth').hidden = !!me;
  $('logout').hidden = !me;
  $('setup').hidden = $('app').hidden = true;
  if (!me) return;

  let profile = await run(sb.from('profiles').select('name').eq('id', me.id).maybeSingle());
  if (!profile) {
    const name = (prompt('Your name, as family will see it:') || '').trim() || me.email.split('@')[0];
    await run(sb.from('profiles').insert({ id: me.id, name }));
  }

  const families = await run(sb.from('families').select('id, name, invite_code').limit(1));
  family = families[0];
  $('setup').hidden = !!family;
  $('app').hidden = !family;
  if (!family) return;

  $('invite').textContent = `${family.name}. Invite code (share only with family): ${family.invite_code}`;
  const members = await run(sb.from('members').select('user_id, profiles(name)').eq('family_id', family.id));
  names = Object.fromEntries(members.map(m => [m.user_id, m.profiles.name]));

  $('people').replaceChildren($('people').querySelector('legend'));
  for (const [id, name] of Object.entries(names)) {
    if (id === me.id) continue;
    const label = document.createElement('label');
    const box = Object.assign(document.createElement('input'), { type: 'checkbox', value: id });
    label.append(box, ' ' + name + ' ');
    $('people').append(label);
  }
  await loadGallery(true);
}

async function loadGallery(reset) {
  if (reset) { shown = 0; $('gallery').replaceChildren(); }
  const photos = await run(sb.from('photos').select('id, owner_id, file_key, visibility')
    .eq('family_id', family.id).order('created_at', { ascending: false })
    .range(shown, shown + PAGE - 1));
  $('more').hidden = photos.length < PAGE;
  if (!photos.length) return;
  shown += photos.length;

  // Temporary private links, valid for one hour
  const links = await run(sb.storage.from('photos').createSignedUrls(photos.map(p => p.file_key), 3600));
  photos.forEach((photo, i) => {
    const figure = document.createElement('figure');
    const link = Object.assign(document.createElement('a'), { href: links[i].signedUrl, target: '_blank' });
    link.append(Object.assign(document.createElement('img'), { src: links[i].signedUrl, loading: 'lazy', alt: 'Family photo' }));
    const caption = document.createElement('figcaption');
    const mine = photo.owner_id === me.id;
    const who = { private: 'Only me', family: 'Family', selected: 'Selected' }[photo.visibility];
    caption.append(mine ? who : 'From ' + (names[photo.owner_id] || 'family'));
    if (mine) {
      const del = Object.assign(document.createElement('button'), { textContent: 'Delete', className: 'plain' });
      on(del, 'click', async () => {
        if (!confirm('Delete this photo for everyone?')) return;
        await run(sb.storage.from('photos').remove([photo.file_key]));
        await run(sb.from('photos').delete().eq('id', photo.id));
        await loadGallery(true);
      });
      caption.append(del);
    }
    figure.append(link, caption);
    $('gallery').append(figure);
  });
}

// Shrink to 2000px and re-save as JPEG. This also removes GPS location data.
async function shrink(file) {
  const image = await createImageBitmap(file, { imageOrientation: 'from-image' })
    .catch(() => { throw new Error(`This browser cannot read ${file.name}. Try a JPG or PNG.`); });
  const scale = Math.min(1, 2000 / Math.max(image.width, image.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise(done => canvas.toBlob(done, 'image/jpeg', 0.82));
}

on($('auth'), 'submit', async e => {
  const login = { email: $('email').value, password: $('password').value };
  if (e.submitter?.value === 'signup') {
    const data = await run(sb.auth.signUp(login));
    if (!data.session) return say('Check your email to confirm, then log in.');
  } else {
    await run(sb.auth.signInWithPassword(login));
  }
  $('auth').reset();
  await start();
});

on($('logout'), 'click', async () => { await run(sb.auth.signOut()); location.reload(); });
on($('join'), 'submit', async () => { await run(sb.rpc('join_family', { code: $('code').value.trim() })); await start(); });
on($('create'), 'submit', async () => { await run(sb.rpc('create_family', { family_name: $('familyName').value.trim() })); await start(); });
on($('more'), 'click', () => loadGallery(false));
$('visibility').addEventListener('change', e => { $('people').hidden = e.target.value !== 'selected'; });

on($('upload'), 'submit', async () => {
  const visibility = $('visibility').value;
  const chosen = [...$('people').querySelectorAll('input:checked')].map(box => box.value);
  if (visibility === 'selected' && !chosen.length) throw new Error('Choose at least one person.');

  const files = [...$('files').files];
  try {
    for (const [i, file] of files.entries()) {
      say(`Uploading ${i + 1} of ${files.length}...`);
      const id = crypto.randomUUID();
      const file_key = `${me.id}/${id}.jpg`;
      await run(sb.storage.from('photos').upload(file_key, await shrink(file), { contentType: 'image/jpeg' }));
      await run(sb.from('photos').insert({ id, family_id: family.id, file_key, visibility }));
      if (visibility === 'selected') {
        await run(sb.from('photo_shares').insert(chosen.map(user_id => ({ photo_id: id, user_id }))));
      }
    }
    $('upload').reset();
    $('people').hidden = true;
    say('Uploaded.');
  } finally {
    await loadGallery(true);
  }
});

start().catch(err => say(err.message));
