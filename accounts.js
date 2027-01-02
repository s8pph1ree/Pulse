const {DatabaseSync}=require('node:sqlite')
const {randomBytes,timingSafeEqual,scrypt}=require('node:crypto')
const derive=require('node:util').promisify(scrypt)
const random=()=>randomBytes(32).toString('hex')
function check(ok,message='Некорректные данные'){if(!ok)throw new Error(message)}
function clean(data){
  const tracks=list=>{
    check(Array.isArray(list)&&list.length<=1000,'Максимум 1000 треков')
    return list.map(({id,title,artist,genre,art,href,license,terms})=>{
      check(/^(a:[\w-]{1,60}|o:[a-f0-9-]{36})$/.test(id))
      for(const field of [title,artist,genre,art,href,license,terms])check(typeof field==='string'&&field.length<=2048)
      return {id,title,artist,genre,art,href,license,terms}
    })
  }
  check(Array.isArray(data.lists)&&data.lists.length<=100,'Максимум 100 плейлистов')
  return {likes:tracks(data.likes),history:tracks(data.history).slice(0,100),lists:data.lists.map(l=>{
    check(typeof l.name==='string'&&l.name.trim()&&l.name.length<=60)
    return {name:l.name,tracks:tracks(l.tracks)}
  })}
}
function open(file){
  const db=new DatabaseSync(file)
  db.exec("CREATE TABLE IF NOT EXISTS users(name TEXT PRIMARY KEY,salt TEXT,key BLOB,data TEXT,rev INTEGER DEFAULT 0); CREATE TABLE IF NOT EXISTS friends(a TEXT,b TEXT,accepted INTEGER DEFAULT 0,PRIMARY KEY(a,b));")
  const sql=q=>db.prepare(q)
  const sessions=new Map()
  async function call({op,token,name,password,target,data,rev}){
    if(op==='register'||op==='login'){
      name=String(name).trim().toLowerCase()
      check(/^[а-яёa-z0-9_-]{3,24}$/u.test(name),'Имя от 3 до 24 букв, цифр, _ или -')
      check(typeof password==='string'&&password.length>=8&&password.length<=128,'Пароль от 8 до 128 символов')
      const row=sql('SELECT salt,key FROM users WHERE name=?').get(name)
      const salt=row?.salt||random(), key=await derive(password,salt,64)
      if(op==='register'){
        check(sql('INSERT OR IGNORE INTO users(name,salt,key) VALUES(?,?,?)').run(name,salt,key).changes,'Имя занято')
      }else check(row&&timingSafeEqual(row.key,key),'Проверь имя и пароль')
      for(const [k,v] of sessions)if(v.until<Date.now())sessions.delete(k)
      token=random()
      sessions.set(token,{name,until:Date.now()+86400000})
    }
    const session=sessions.get(token)
    check(session&&session.until>Date.now(),'Войди снова')
    name=session.name
    if(op==='logout'){sessions.delete(token);return {}}
    if(op==='save'){
      const json=JSON.stringify(clean(data))
      check(Buffer.byteLength(json)<1900000,'Библиотека слишком большая')
      check(sql('UPDATE users SET data=?,rev=rev+1 WHERE name=? AND rev=?').run(json,name,rev).changes,'Обнови профиль перед сохранением')
      return {rev:rev+1}
    }
    if(['invite','accept','remove'].includes(op)){
      target=String(target).trim().toLowerCase()
      check(name!==target&&sql('SELECT 1 FROM users WHERE name=?').get(target),'Другой пользователь не найден')
      if(op==='invite'){
        check(!sql('SELECT 1 FROM friends WHERE (a=? AND b=?) OR (a=? AND b=?)').get(name,target,target,name),'Заявка или дружба уже есть')
        sql('INSERT INTO friends(a,b) VALUES(?,?)').run(name,target)
      }else if(op==='accept')check(sql('UPDATE friends SET accepted=1 WHERE a=? AND b=?').run(target,name).changes,'Нет заявки')
      else sql('DELETE FROM friends WHERE (a=? AND b=?) OR (a=? AND b=?)').run(name,target,target,name)
    }
    const row=sql('SELECT data,rev FROM users WHERE name=?').get(name)
    return {token,name,rev:row.rev,data:JSON.parse(row.data)||{likes:[],history:[],lists:[]},friends:sql('SELECT * FROM friends WHERE a=? OR b=?').all(name,name)}
  }
  return {call,close:()=>db.close()}
}
module.exports={open}
