(()=>{
  const dialog=$('sonarDialog')
  const node=(type,text='')=>{const el=document.createElement(type);el.textContent=text;return el}
  function button(text,action){
    const el=node('button',text);el.className='chip'
    el.onclick=async()=>{el.disabled=true;try{await action()}catch(e){sonar.report(e)}finally{el.disabled=false}}
    return el
  }
  function input(placeholder,type='text'){
    const el=node('input');el.placeholder=placeholder;el.type=type;el.maxLength=128;return el
  }
  function row(...children){const el=node('div');el.className='chips';el.append(...children);return el}
  function show(title,...items){
    dialog.replaceChildren(row(node('strong',title),button('✕',()=>dialog.close())),...items)
    if(!dialog.open)dialog.showModal()
  }
  function save(){dialog.close();sonar.save();tools()}
  function create(t){
    const name=input('Название плейлиста');name.maxLength=60
    const submit=()=>{
      if(!name.value.trim()||sonar.data.lists.some(l=>l.name===name.value.trim())){name.value='';name.placeholder='Введите уникальное имя';return}
      sonar.data.lists.push({name:name.value.trim(),tracks:t?[t]:[]});save()
    }
    name.onkeydown=e=>{if(e.key==='Enter')submit()}
    show('Новый плейлист',name,button('Создать',submit));name.focus()
  }
  function options(t){
    if(!t)return
    const items=[node('p',t.artist+' · '+sonar.source(t))]
    if(t.href)items.push(button('Оригинал ↗',()=>sonar.api('link',t.href)))
    if(t.terms)items.push(button(t.license+' ↗',()=>sonar.api('link',t.terms)))
    items.push(button('＋ Новый плейлист',()=>create(t)))
    for(const l of sonar.data.lists){
      const inList=l.tracks.some(x=>x.id===t.id)
      items.push(button((inList?'Убрать из «':'Добавить в «')+l.name+'»',()=>{
        l.tracks=inList?l.tracks.filter(x=>x.id!==t.id):[...l.tracks,t];save()
      }))
    }
    show(t.title,...items)
  }
  function playlist(l){
    const rows=l.tracks.map((t,i)=>row(button(t.title+' · '+t.artist,()=>{
      if(!sonar.playable(t)){dialog.close();return toast('Выберите исходный файл ещё раз через «＋ Файлы»')}
      dialog.close();const list=l.tracks.filter(sonar.playable);NP.play(list,list.indexOf(t),{source:'card',sourceTitle:l.name})
    }),button('−',()=>{l.tracks.splice(i,1);sonar.save();playlist(l)})))
    show(l.name,...rows,node('p','Добавляйте треки через ••• в поиске и библиотеке.'),button('Удалить плейлист',()=>show('Удалить «'+l.name+'»?',button('Удалить',()=>{
      sonar.data.lists=sonar.data.lists.filter(x=>x!==l);save()
    }))))
  }
  let filter=''
  function tools(){
    const n=$('sonarTools');n.replaceChildren()
    if(tab==='my'){
      n.append(row(button('＋ Файлы',()=>$('sonarFiles').click()),button('＋ Плейлист',()=>create()),...sonar.data.lists.map(l=>button(l.name,()=>playlist(l)))))
    }else if(tab==='search'){
      n.append(row(...['Все','Audius','Openverse','На ПК'].map((name,i)=>{
        const id=['','a','o','l'][i]
        const b=button(name,()=>{filter=sonar.filter=id;tools();if(lastQuery)player.cmd('search',lastQuery)})
        b.classList.toggle('selected',filter===id);return b
      })))
    }
  }
  $('sonarFiles').onchange=e=>{
    for(const f of e.target.files){
      if(!/\.(wav|mp3|m4a|ogg|opus|flac|aac|webm)$/i.test(f.name))continue
      const id='l:'+f.size+'-'+f.lastModified+'-'+encodeURIComponent(f.name)
      if(sonar.files.has(id))continue
      const parts=f.name.replace(/\.[^.]+$/,'').split(' - ')
      sonar.files.set(id,sonar.remember({id,artist:parts.length>1?parts[0]:'Локальный файл',title:parts.at(-1),url:URL.createObjectURL(f),art:'',genre:''}))
    }
    e.target.value='';sonar.publish()
  }
  $('list').addEventListener('click',e=>{
    const b=e.target.closest('[data-more]');if(!b)return
    e.stopImmediatePropagation();options(tracks[+b.dataset.more])
  },true)
  $('artWrap').addEventListener('click',()=>options(sonar.known.get(state.id)))
  function profileUI(){
    const {name,server}=sonar.id,n=$('sonarAccount'),f=$('sonarFriends')
    n.replaceChildren(node('p',server));f.replaceChildren()
    $('logoutBtn').hidden=!name
    if(!name){
      const login=input('Имя пользователя'),password=input('Пароль от 8 символов','password')
      const auth=op=>sonar.change(op,{name:login.value,password:password.value})
      password.onkeydown=e=>{if(e.key==='Enter')auth('login').catch(sonar.report)}
      n.append(login,password,row(button('Войти',()=>auth('login')),button('Создать аккаунт',()=>auth('register'))))
      f.append(node('p','Войдите в SONAR, чтобы приглашать друзей.'))
    }else{
      n.append(row(button('Выйти',()=>player.logout())))
      const who=input('Имя друга')
      async function act(op,target){await sonar.api(op,{target});await sonar.refresh()}
      f.append(row(who,button('＋',()=>act('invite',who.value)),button('Обновить',sonar.refresh)))
      for(const {a,b,accepted} of sonar.friends){
        const incoming=name===b,target=incoming?a:b
        const r=row(node('strong',target))
        if(!accepted&&incoming)r.append(button('Принять',()=>act('accept',target)))
        r.append(button(accepted?'Удалить':incoming?'Отклонить':'Отменить заявку',()=>act('remove',target)))
        f.append(r)
      }
    }
    n.append(button('Источники и приватность',()=>show('О SONAR',node('p','Запросы поиска отправляются в Audius и Openverse. Потоки и обложки поступают от поставщиков. Для треков Jamendo указаны автор и лицензия. Онлайн-библиотека и история сохраняются на сервере аккаунта. Локальные файлы остаются на ПК. Включайте Off Orbit только для своих записей с правом передачи в игру.'),
      button('Конфиденциальность Audius ↗',()=>sonar.api('link','https://audius.co/documents/PrivacyPolicy.pdf')),
      button('Условия Audius ↗',()=>sonar.api('link','https://redirect.audius.co/documents/ApiTerms.pdf')))))
  }
  window.addEventListener('sonar-tab',tools)
  window.addEventListener('sonar-change',()=>{tools();profileUI()})
  tools();profileUI()
})()
