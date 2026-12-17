import { describe,expect,it } from 'vitest';
import { evaluateApOriginConsent } from '../service/ApOriginConsent.js';
import { AS_PUBLIC } from '../../utils/searchConsent.js';
const actorUri='https://origin.example/users/alice',objectUri='https://origin.example/notes/1';
const identity={actorUri,objectUri};
const actor={id:actorUri,type:'Person',indexable:true};
const post={id:objectUri,type:'Note',attributedTo:actorUri,to:[AS_PUBLIC],content:'Synthetic'};
describe('verified AP origin search consent candidate',()=>{
  it('uses current exact actor and object with explicit public consent',()=>{
    const allowed=evaluateApOriginConsent(identity,post,actor);
    expect(allowed.decision).toBe('allow');
    expect(evaluateApOriginConsent(identity,{...post,content:'New'},actor).digest).not.toBe(allowed.digest);
    expect(evaluateApOriginConsent(identity,{...post,to:[],cc:[AS_PUBLIC]},actor).decision).toBe('deny');
    expect(evaluateApOriginConsent(identity,post,{id:actorUri,type:'Person'}).decision).toBe('deny');
  });
  it('honors object and account restrictions even against explicit object opt-in',()=>{
    const explicit={...post,searchableBy:[AS_PUBLIC]};
    for(const restricted of [{...actor,indexable:false},{...actor,discoverable:false},
      {...actor,searchableBy:['https://origin.example/users/alice/followers']},{...actor,summary:'#noindex'}]){
      expect(evaluateApOriginConsent(identity,explicit,restricted).decision).toBe('deny');
    }
    expect(evaluateApOriginConsent(identity,{...post,searchableBy:['https://origin.example/private']},actor).decision).toBe('deny');
  });
  it('refuses missing, conflicting or unrelated authority rather than inferring withdrawal',()=>{
    for(const bad of [null,{...post,type:['Note']},{...post,id:'https://origin.example/notes/other'},{...post,attributedTo:[actorUri,'https://origin.example/users/bob']}])
      expect(()=>evaluateApOriginConsent(identity,bad,actor)).toThrow();
    expect(()=>evaluateApOriginConsent(identity,post,{...actor,type:['Person']})).toThrow();
    expect(()=>evaluateApOriginConsent(identity,post,{...actor,id:'https://origin.example/users/bob'})).toThrow();
    expect(()=>evaluateApOriginConsent(identity,{id:objectUri,type:'Tombstone'},actor)).toThrow();
    expect(evaluateApOriginConsent(identity,{id:objectUri,type:'Tombstone',attributedTo:actorUri},actor).decision).toBe('deny');
  });
});
