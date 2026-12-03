const store={get(){},getAll(){return []},set(){},delete(){},has(){return false}};module.exports={cookies:async()=>store,headers:async()=>new Headers(),draftMode:async()=>({isEnabled:false})};
