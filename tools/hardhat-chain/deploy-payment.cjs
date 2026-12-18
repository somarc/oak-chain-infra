// Deploys ValidatorPaymentV5 to the network `hardhat run --network <name>` names and prints one JSON line
// ({ contractAddress, deployer, chainId, txHash }). Run by src/harness/hardhat-chain.mjs from inside an
// oak-chain-smart-contracts checkout (cwd), so `hardhat` resolves from that checkout. Writes no files.

const hre = globalThis.hre || require(require.resolve('hardhat', { paths: [process.cwd()] }));

async function main() {
  const [deployer] = await hre.ethers.getSigners();
  const treasury = process.env.CLUSTER_TREASURY_ADDRESS || deployer.address;
  const Contract = await hre.ethers.getContractFactory('ValidatorPaymentV5');
  const contract = await Contract.deploy(treasury);
  await contract.waitForDeployment();
  const network = await hre.ethers.provider.getNetwork();
  process.stdout.write(`${JSON.stringify({
    chainId: Number(network.chainId),
    contractAddress: await contract.getAddress(),
    deployer: deployer.address,
    treasury,
    txHash: contract.deploymentTransaction()?.hash ?? null,
  })}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
  process.exitCode = 1;
});
