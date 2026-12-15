// Charities a coin's creator fees can go to.
//
// pump.fun routes charity fees through donate.gg: at launch the SDK's
// createDonationFeePda(mint, configId) makes the fee destination, which is
// then set as the only fee shareholder (updateFeeShares, 100%). donate.gg's
// directory has 10,000+ verified nonprofits. This is a starter catalog
// with the same shape. Before going live, swap it for donate.gg's directory
// and fill each donateConfigId with the config id donate.gg gives you.

export const CAUSES = [
  'Children',
  'Health',
  'Water',
  'Hunger',
  'Animals',
  'Environment',
  'Disaster relief',
  'Education',
  'Poverty',
  'Veterans',
  'Internet & tech',
];

// [name, cause, blurb, official site, other names it is known by]
// Every site was checked to load as that organization's official site.
// Logos in public/logos/charities come from these sites (or their Wikipedia
// logo where the site only has a tiny favicon).
const list = [
  // Children
  ['St. Jude Children\'s Research Hospital', 'Children', 'Treats and researches childhood cancer and other deadly diseases.', 'stjude.org'],
  ['Make-A-Wish America', 'Children', 'Grants wishes for children with critical illnesses.', 'wish.org'],
  ['Save the Children', 'Children', 'Health, education and protection for children worldwide.', 'savethechildren.org'],
  ['UNICEF USA', 'Children', 'Supports UNICEF\'s work for children in over 190 countries.', 'unicefusa.org'],
  ['Boys & Girls Clubs of America', 'Children', 'After-school programs for young people.', 'bgca.org'],
  ['Big Brothers Big Sisters of America', 'Children', 'One-to-one mentoring for kids.', 'bbbs.org'],

  // Health
  ['Doctors Without Borders USA', 'Health', 'Emergency medical care where it is needed most.', 'doctorswithoutborders.org'],
  ['American Cancer Society', 'Health', 'Cancer research, patient support and prevention.', 'cancer.org'],
  ['Partners In Health', 'Health', 'Health care for people in poor communities.', 'pih.org'],
  ['Alzheimer\'s Association', 'Health', 'Alzheimer\'s care, support and research.', 'alz.org'],
  ['American Heart Association', 'Health', 'Fights heart disease and stroke.', 'heart.org'],
  ['Lung Cancer Foundation of America', 'Health', 'Funds lung cancer research.', 'lcfamerica.org'],
  ['The Michael J. Fox Foundation', 'Health', 'Research toward a cure for Parkinson\'s disease.', 'michaeljfox.org'],
  ['NAMI', 'Health', 'National Alliance on Mental Illness: mental health support and education.', 'nami.org'],
  ['The Trevor Project', 'Health', 'Crisis support for LGBTQ+ young people.', 'thetrevorproject.org'],

  // Water
  ['charity: water', 'Water', 'Clean and safe drinking water projects.', 'charitywater.org'],
  ['WaterAid America', 'Water', 'Clean water, toilets and hygiene.', 'wateraid.org/us'],
  ['Water.org', 'Water', 'Access to safe water and sanitation.', 'water.org'],

  // Hunger
  ['Feeding America', 'Hunger', 'Network of food banks across the US.', 'feedingamerica.org'],
  ['World Food Program USA', 'Hunger', 'Supports the UN World Food Programme.', 'wfpusa.org'],
  ['No Kid Hungry', 'Hunger', 'Ending childhood hunger in America.', 'nokidhungry.org'],
  ['Action Against Hunger', 'Hunger', 'Treats and prevents malnutrition.', 'actionagainsthunger.org'],

  // Animals
  ['ASPCA', 'Animals', 'Prevents cruelty to animals.', 'aspca.org'],
  ['Best Friends Animal Society', 'Animals', 'No-kill animal shelters.', 'bestfriends.org'],
  ['Humane World for Animals', 'Animals', 'Animal protection and rescue. Formerly the Humane Society of the United States.', 'humaneworld.org', ['Humane Society of the United States', 'Humane Society', 'HSUS']],
  ['World Wildlife Fund', 'Animals', 'Wildlife and habitat conservation.', 'worldwildlife.org'],
  ['Wildlife Conservation Society', 'Animals', 'Saves wildlife and wild places.', 'wcs.org'],

  // Environment
  ['The Ocean Cleanup', 'Environment', 'Removes plastic from oceans and rivers.', 'theoceancleanup.com'],
  ['Oceana', 'Environment', 'Protects and restores the oceans.', 'oceana.org'],
  ['The Nature Conservancy', 'Environment', 'Conserves land and water.', 'nature.org'],
  ['Rainforest Trust', 'Environment', 'Protects tropical forests.', 'rainforesttrust.org'],
  ['One Tree Planted', 'Environment', 'Reforestation around the world.', 'onetreeplanted.org'],
  ['Surfrider Foundation', 'Environment', 'Protects oceans, waves and beaches.', 'surfrider.org'],

  // Disaster relief
  ['American Red Cross', 'Disaster relief', 'Disaster relief, blood donation and emergency help.', 'redcross.org'],
  ['Direct Relief', 'Disaster relief', 'Medical aid for people hit by disasters.', 'directrelief.org'],
  ['Team Rubicon', 'Disaster relief', 'Veteran-led disaster response.', 'teamrubiconusa.org'],
  ['International Rescue Committee', 'Disaster relief', 'Helps people affected by crises.', 'rescue.org'],

  // Education
  ['Khan Academy', 'Education', 'Free world-class education online.', 'khanacademy.org'],
  ['DonorsChoose', 'Education', 'Funds classroom projects for teachers.', 'donorschoose.org'],
  ['Room to Read', 'Education', 'Literacy and girls\' education.', 'roomtoread.org'],
  ['Girls Who Code', 'Education', 'Teaches girls to code.', 'girlswhocode.com'],

  // Poverty
  ['Habitat for Humanity', 'Poverty', 'Builds affordable homes.', 'habitat.org'],
  ['GiveDirectly', 'Poverty', 'Sends cash directly to people living in poverty.', 'givedirectly.org'],
  ['Heifer International', 'Poverty', 'Helps families farm their way out of poverty.', 'heifer.org'],

  // Veterans
  ['Wounded Warrior Project', 'Veterans', 'Programs for wounded veterans.', 'woundedwarriorproject.org'],
  ['Fisher House Foundation', 'Veterans', 'Free lodging for military families during medical care.', 'fisherhouse.org'],

  // Internet & tech
  ['Electronic Frontier Foundation', 'Internet & tech', 'Defends digital privacy and free expression.', 'eff.org'],
  ['Wikimedia Foundation', 'Internet & tech', 'Runs Wikipedia.', 'wikimediafoundation.org'],
  ['Internet Archive', 'Internet & tech', 'A free digital library of the web.', 'archive.org'],
];

const slug = (s) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export const CHARITIES = list.map(([name, cause, blurb, site, aliases = []]) => ({
  id: slug(name),
  name,
  cause,
  blurb,
  website: `https://${site}`,
  logo: `/logos/charities/${slug(name)}.png`,
  aliases,
  donateConfigId: null, // donate.gg config id, required before launching on mainnet
}));

const norm = (s) => s.toLowerCase().replace(/^the\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();

// Find a charity by id ("charity:the-ocean-cleanup") or by name ("ocean cleanup").
export function findCharity(query) {
  const q = String(query || '').trim();
  if (!q) return null;
  const id = q.toLowerCase().replace(/^charity:/, '');
  const byId = CHARITIES.find((c) => c.id === id);
  if (byId) return byId;
  const n = norm(q);
  if (n.length < 3) return null;
  return (
    CHARITIES.find((c) => norm(c.name) === n || c.aliases.some((x) => norm(x) === n)) ??
    CHARITIES.find((c) => [c.name, ...c.aliases].some((x) => norm(x).includes(n))) ??
    CHARITIES.find((c) => n.includes(norm(c.name))) ??
    null
  );
}
