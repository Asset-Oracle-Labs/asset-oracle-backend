import "dotenv/config";
import { ethers } from "hardhat";

const CHAIN = 42421n;
const OWNER = "0x3d3724d20d9d5db5a40819869057b37465a0c67d";
const TREASURY = "0x650fBE31b1710b27Ea9eBe03862BC93145Fb3d77";
const POOL = "0xb86e97b85e816ed0fe170a2dc3b5558232792553";
const USDC = "0xc33741fddEBeA854d265db6F9707900Efb0211a2";
const ERC20 = ["function decimals() view returns (uint8)", "function symbol() view returns (string)"];
const MANAGER = [
 "function owner() view returns(address)", "function treasury() view returns(address)",
 "function validatorRewardPool() view returns(address)", "function verify() view returns(address)",
 "function stablecoins(uint8) view returns(address token,uint8 decimals,bool enabled)",
 "function hasRole(bytes32,address) view returns(bool)", "function MARKET_CREATOR_ROLE() view returns(bytes32)",
 "function AUTOMATED_MARKET_CREATOR_ROLE() view returns(bytes32)", "function ORACLE_RESOLVER_ROLE() view returns(bytes32)",
 "function tradingFeeBps() view returns(uint256)", "function settlementFeeBps() view returns(uint256)",
 "function VALIDATOR_SHARE_OF_SETTLEMENT_FEE_BPS() view returns(uint256)",
 "function minimumStake(uint8) view returns(uint256)", "function disputeBond(uint8) view returns(uint256)",
 "function minimumPerSide(uint8) view returns(uint256)"
];
const VERIFY = ["function owner() view returns(address)", "function pendingOwner() view returns(address)",
 "function getValidators() view returns(address[5])", "function isRequester(address) view returns(bool)"];
function check(label:string, ok:boolean) { if(!ok) throw new Error("FAIL "+label); console.log("PASS "+label); }
function same(a:string,b:string){ return a.toLowerCase()===b.toLowerCase(); }
async function main(){
 const n=await ethers.provider.getNetwork(); check("Enugu chain ID 42421",n.chainId===CHAIN);
 const tokenCode=await ethers.provider.getCode(USDC); check("USDC contract code exists",tokenCode!=="0x");
 const token=new ethers.Contract(USDC,ERC20,ethers.provider); const decimals=Number(await token.decimals()); const symbol=String(await token.symbol());
 check("USDC decimals are 6",decimals===6); console.log("INFO token symbol:",symbol);
 const managerAddress=process.env.V5_MARKET_MANAGER_ADDRESS?.trim();
 const verifyAddress=process.env.V5_VERIFY_ADDRESS?.trim();
 const bot=process.env.AUTOMATION_WALLET_ADDRESS?.trim();
 const validatorText=process.env.V5_VERIFY_VALIDATORS?.trim();
 if(!managerAddress||!ethers.isAddress(managerAddress)||!verifyAddress||!ethers.isAddress(verifyAddress)||!bot||!ethers.isAddress(bot)||!validatorText) throw new Error("Set V5_MARKET_MANAGER_ADDRESS, V5_VERIFY_ADDRESS, AUTOMATION_WALLET_ADDRESS, and V5_VERIFY_VALIDATORS (five comma-separated public addresses).");
 const validators=validatorText.split(",").map(x=>ethers.getAddress(x.trim())); check("exactly five unique validators",validators.length===5&&new Set(validators.map(x=>x.toLowerCase())).size===5);
 check("manager code exists",await ethers.provider.getCode(managerAddress)!=="0x"); check("Verify code exists",await ethers.provider.getCode(verifyAddress)!=="0x");
 const m=new ethers.Contract(managerAddress,MANAGER,ethers.provider); const v=new ethers.Contract(verifyAddress,VERIFY,ethers.provider);
 check("manager owner matches pinned owner",same(await m.owner(),OWNER)); check("Verify owner matches pinned owner",same(await v.owner(),OWNER));
 check("manager treasury matches",same(await m.treasury(),TREASURY)); check("manager validator reward pool matches",same(await m.validatorRewardPool(),POOL));
 check("manager points to supplied Verify",same(await m.verify(),verifyAddress)); check("Verify authorizes manager requester",await v.isRequester(managerAddress));
 const onchain = Array.from(await v.getValidators()).map((a: string) => ethers.getAddress(a));
 console.log("INFO on-chain Verify validators:", onchain.join(","));

 const expectedSet = new Set(validators.map((a: string) => a.toLowerCase()));
 const onchainSet = new Set(onchain.map((a: string) => a.toLowerCase()));
 check(
   "Verify validator set matches (order-independent)",
   expectedSet.size === 5 && onchainSet.size === 5 && validators.every((a: string) => onchainSet.has(a.toLowerCase()))
 );
 const stable=await m.stablecoins(0); check("USDC enabled and configured",same(stable.token,USDC)&&Number(stable.decimals)===6&&stable.enabled);
 const u1=await m.stablecoins(1),u2=await m.stablecoins(2); check("USDT and cNGN disabled",!u1.enabled&&!u2.enabled);
 const admin=ethers.ZeroHash,creator=await m.MARKET_CREATOR_ROLE(),auto=await m.AUTOMATED_MARKET_CREATOR_ROLE(),resolver=await m.ORACLE_RESOLVER_ROLE();
 check("owner admin role",await m.hasRole(admin,OWNER)); check("owner manual creator role",await m.hasRole(creator,OWNER)); check("owner automated creator role",await m.hasRole(auto,OWNER)); check("owner resolver role",await m.hasRole(resolver,OWNER));
 check("automation wallet manual creator role",await m.hasRole(creator,bot)); check("automation wallet automated creator role",await m.hasRole(auto,bot));
 check("1 percent trading fee",Number(await m.tradingFeeBps())===100); check("10 percent settlement fee",Number(await m.settlementFeeBps())===1000); check("validator share 15 percent",Number(await m.VALIDATOR_SHARE_OF_SETTLEMENT_FEE_BPS())===1500);
 check("USDC minimum stake 2",await m.minimumStake(0)===2000000n); check("USDC dispute bond 5",await m.disputeBond(0)===5000000n); check("USDC minimum per side 5",await m.minimumPerSide(0)===5000000n);
 console.log("V5 ENUGU READ-ONLY PREFLIGHT PASSED. No transactions submitted.");
}
main().catch(e=>{console.error("PREFLIGHT FAILED:",e instanceof Error?e.message:e);process.exitCode=1;});
