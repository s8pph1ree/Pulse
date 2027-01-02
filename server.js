const backend=require('./accounts').open(process.env.SONAR_DB||'sonar.sqlite')
const attempts=new Map()
require('node:http').createServer(async(req,res)=>{
  res.setHeader('Content-Type','application/json')
  res.setHeader('Cache-Control','no-store')
  try{
    if(req.url!=='/api'||req.method!=='POST'||req.headers['content-type']!=='application/json'||req.headers.origin)throw Error('Неверный запрос')
    let raw=''
    req.setEncoding('utf8')
    for await(const chunk of req){raw+=chunk;if(raw.length>2000000)throw Error('Запрос слишком большой')}
    const body=JSON.parse(raw)
    if(['login','register'].includes(body.op)){
      const key=req.socket.remoteAddress
      const count=attempts.get(key)||0
      if(count>=30)throw Error('Повтори через минуту')
      attempts.set(key,count+1)
    }
    res.end(JSON.stringify(await backend.call(body)))
  }catch(e){res.statusCode=400;res.end(JSON.stringify({error:e.code||e instanceof SyntaxError?'Ошибка запроса':e.message}))}
}).listen(Number(process.env.SONAR_PORT||3478),'127.0.0.1',function(){console.log('SONAR http://127.0.0.1:'+this.address().port+'/api')})
setInterval(()=>attempts.clear(),60000).unref()
