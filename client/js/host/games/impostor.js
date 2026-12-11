// Impostor: social deduction. Every player is dealt a secret word — the same
// word for everyone except the impostor, who gets the pair's OTHER word
// (the crew has Coffee, the impostor has Tea). Which side of the pair the crew
// gets is randomized each round. Clues are given either all at once (everyone
// submits secretly, then everything is revealed together) or one at a time —
// in turn order, each clue public the moment it is given, so later players
// (possibly the impostor) hear the earlier clues first. Then the group
// discusses in the room chat and votes: catch the impostor and they get one
// last chance to guess the crew's word and steal the win — miss (or tie) and
// the impostor gets away.
//
// Privacy: the word assignment lives only in this session's memory. A player
// is sent ONLY their own word. With `impostorKnows: false` the impostor's
// live view carries no flag at all — it is shaped exactly like a crew view —
// so nobody can tell who holds the odd word. The impostor's identity and both
// words are revealed only on the results screen.
import { clampInt, shuffle, sanitizeSecretWord, GameTimer, ReadyGate } from './shared.js';
import { snapshotSession, restoreSession } from '../session-snapshot.js';

export const meta = {
  id: 'impostor',
  name: 'Impostor - clues',
  desc: 'Everyone gets a secret word — the impostor gets a different one. Give clues, discuss, vote the impostor out.',
  category: 'social',
  minPlayers: 3,
  maxPlayers: 12,
};

export const DEFAULT_SETTINGS = {
  roundMinutes: 8, // whole round incl. discussion; 0 = off (play until the vote resolves)
  clueSeconds: 45, // 'all': submission window; 'one': per-player turn timer; 0 = off
  revealMode: 'all', // 'all' = submit secretly, reveal together; 'one' = take turns
  impostorKnows: true, // does the impostor know they're the impostor?
  difficulty: 'easy', // easy = curated pairs, medium = same category, hard = any two words
};

// Validate a partial settings patch (never trust the client).
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.roundMinutes !== undefined) out.roundMinutes = clampInt(patch.roundMinutes, 0, 30, prev.roundMinutes);
  if (patch.clueSeconds !== undefined) out.clueSeconds = clampInt(patch.clueSeconds, 0, 180, prev.clueSeconds);
  if (patch.revealMode !== undefined) {
    out.revealMode = patch.revealMode === 'one' ? 'one' : patch.revealMode === 'all' ? 'all' : prev.revealMode;
  }
  if (patch.impostorKnows !== undefined) {
    out.impostorKnows = patch.impostorKnows === true || patch.impostorKnows === 'yes'
      ? true
      : patch.impostorKnows === false || patch.impostorKnows === 'no' ? false : prev.impostorKnows;
  }
  if (patch.difficulty !== undefined) {
    out.difficulty = ['easy', 'medium', 'hard'].includes(patch.difficulty) ? patch.difficulty : prev.difficulty;
  }
  return out;
}

// The prompt pack: near-identical word pairs. Which side (`a` or `b`) the
// crew gets is randomized each round — see startGame. `cat` is flavour for
// the results screen.
export const PROMPTS = [
  // Food & Drink
  { a: 'Coffee', b: 'Tea', cat: 'Food & Drink' },
  { a: 'Beer', b: 'Wine', cat: 'Food & Drink' },
  { a: 'Milkshake', b: 'Smoothie', cat: 'Food & Drink' },
  { a: 'Pizza', b: 'Lasagna', cat: 'Food & Drink' },
  { a: 'Burger', b: 'Hot dog', cat: 'Food & Drink' },
  { a: 'Pancakes', b: 'Waffles', cat: 'Food & Drink' },
  { a: 'Ice cream', b: 'Sorbet', cat: 'Food & Drink' },
  { a: 'Spaghetti', b: 'Ramen', cat: 'Food & Drink' },
  { a: 'Sushi', b: 'Sashimi', cat: 'Food & Drink' },
  { a: 'Popcorn', b: 'Potato chips', cat: 'Food & Drink' },
  { a: 'Cheesecake', b: 'Pie', cat: 'Food & Drink' },
  { a: 'Lemonade', b: 'Iced tea', cat: 'Food & Drink' },
  { a: 'Ketchup', b: 'Mustard', cat: 'Food & Drink' },
  { a: 'Chocolate', b: 'Caramel', cat: 'Food & Drink' },
  { a: 'Bread', b: 'Toast', cat: 'Food & Drink' },
  { a: 'Salt', b: 'Sugar', cat: 'Food & Drink' },
  { a: 'Soup', b: 'Stew', cat: 'Food & Drink' },
  { a: 'Salad', b: 'Coleslaw', cat: 'Food & Drink' },
  { a: 'Steak', b: 'Ribs', cat: 'Food & Drink' },
  { a: 'Cocktail', b: 'Mocktail', cat: 'Food & Drink' },
  { a: 'Donut', b: 'Bagel', cat: 'Food & Drink' },
  { a: 'Croissant', b: 'Baguette', cat: 'Food & Drink' },
  { a: 'Honey', b: 'Syrup', cat: 'Food & Drink' },
  { a: 'Butter', b: 'Margarine', cat: 'Food & Drink' },
  { a: 'Garlic', b: 'Onion', cat: 'Food & Drink' },
  { a: 'Ginger', b: 'Cinnamon', cat: 'Food & Drink' },
  { a: 'Mint', b: 'Basil', cat: 'Food & Drink' },
  { a: 'Apple', b: 'Pear', cat: 'Food & Drink' },
  { a: 'Peach', b: 'Apricot', cat: 'Food & Drink' },
  { a: 'Grape', b: 'Raisin', cat: 'Food & Drink' },
  { a: 'Lemon', b: 'Lime', cat: 'Food & Drink' },
  { a: 'Banana', b: 'Plantain', cat: 'Food & Drink' },
  { a: 'Strawberry', b: 'Raspberry', cat: 'Food & Drink' },
  { a: 'Pineapple', b: 'Mango', cat: 'Food & Drink' },
  { a: 'Coconut', b: 'Peanut', cat: 'Food & Drink' },
  { a: 'Carrot', b: 'Radish', cat: 'Food & Drink' },
  { a: 'Potato', b: 'Sweet potato', cat: 'Food & Drink' },
  { a: 'Broccoli', b: 'Cauliflower', cat: 'Food & Drink' },
  { a: 'Cucumber', b: 'Zucchini', cat: 'Food & Drink' },
  { a: 'Mushroom', b: 'Truffle', cat: 'Food & Drink' },
  { a: 'Cheese', b: 'Yoghurt', cat: 'Food & Drink' },
  { a: 'Shrimp', b: 'Prawn', cat: 'Food & Drink' },
  { a: 'Lobster', b: 'Crab', cat: 'Food & Drink' },
  { a: 'Bacon', b: 'Sausage', cat: 'Food & Drink' },
  { a: 'Turkey', b: 'Goose', cat: 'Food & Drink' },
  { a: 'Picnic', b: 'BBQ', cat: 'Food & Drink' },

  // Animals
  { a: 'Cat', b: 'Dog', cat: 'Animals' },
  { a: 'Lion', b: 'Tiger', cat: 'Animals' },
  { a: 'Horse', b: 'Donkey', cat: 'Animals' },
  { a: 'Shark', b: 'Dolphin', cat: 'Animals' },
  { a: 'Whale', b: 'Seal', cat: 'Animals' },
  { a: 'Penguin', b: 'Polar bear', cat: 'Animals' },
  { a: 'Eagle', b: 'Hawk', cat: 'Animals' },
  { a: 'Owl', b: 'Bat', cat: 'Animals' },
  { a: 'Rabbit', b: 'Squirrel', cat: 'Animals' },
  { a: 'Mouse', b: 'Hamster', cat: 'Animals' },
  { a: 'Snake', b: 'Lizard', cat: 'Animals' },
  { a: 'Crocodile', b: 'Alligator', cat: 'Animals' },
  { a: 'Frog', b: 'Toad', cat: 'Animals' },
  { a: 'Elephant', b: 'Rhinoceros', cat: 'Animals' },
  { a: 'Giraffe', b: 'Ostrich', cat: 'Animals' },
  { a: 'Bee', b: 'Wasp', cat: 'Animals' },
  { a: 'Butterfly', b: 'Moth', cat: 'Animals' },
  { a: 'Ant', b: 'Termite', cat: 'Animals' },
  { a: 'Spider', b: 'Scorpion', cat: 'Animals' },
  { a: 'Turtle', b: 'Tortoise', cat: 'Animals' },
  { a: 'Chicken', b: 'Duck', cat: 'Animals' },
  { a: 'Parrot', b: 'Toucan', cat: 'Animals' },
  { a: 'Octopus', b: 'Squid', cat: 'Animals' },
  { a: 'Jellyfish', b: 'Starfish', cat: 'Animals' },
  { a: 'Goat', b: 'Sheep', cat: 'Animals' },
  { a: 'Cow', b: 'Buffalo', cat: 'Animals' },
  { a: 'Camel', b: 'Llama', cat: 'Animals' },
  { a: 'Kangaroo', b: 'Wallaby', cat: 'Animals' },
  { a: 'Panda', b: 'Koala', cat: 'Animals' },
  { a: 'Wolf', b: 'Fox', cat: 'Animals' },
  { a: 'Bear', b: 'Gorilla', cat: 'Animals' },
  { a: 'Deer', b: 'Antelope', cat: 'Animals' },
  { a: 'Pig', b: 'Boar', cat: 'Animals' },
  { a: 'Pigeon', b: 'Dove', cat: 'Animals' },
  { a: 'Sparrow', b: 'Robin', cat: 'Animals' },
  { a: 'Flamingo', b: 'Swan', cat: 'Animals' },
  { a: 'Goldfish', b: 'Koi', cat: 'Animals' },
  { a: 'Snail', b: 'Slug', cat: 'Animals' },
  { a: 'Hedgehog', b: 'Porcupine', cat: 'Animals' },
  { a: 'Raccoon', b: 'Skunk', cat: 'Animals' },
  { a: 'Beaver', b: 'Otter', cat: 'Animals' },
  { a: 'Leopard', b: 'Cheetah', cat: 'Animals' },

  // Places
  { a: 'Beach', b: 'Swimming pool', cat: 'Places' },
  { a: 'Hotel', b: 'Hostel', cat: 'Places' },
  { a: 'Cinema', b: 'Theater', cat: 'Places' },
  { a: 'Library', b: 'Bookstore', cat: 'Places' },
  { a: 'Museum', b: 'Art gallery', cat: 'Places' },
  { a: 'Zoo', b: 'Aquarium', cat: 'Places' },
  { a: 'Amusement park', b: 'Water park', cat: 'Places' },
  { a: 'Market', b: 'Supermarket', cat: 'Places' },
  { a: 'Restaurant', b: 'Café', cat: 'Places' },
  { a: 'Airport', b: 'Train station', cat: 'Places' },
  { a: 'Gym', b: 'Stadium', cat: 'Places' },
  { a: 'School', b: 'University', cat: 'Places' },
  { a: 'Prison', b: 'Police station', cat: 'Places' },
  { a: 'Castle', b: 'Palace', cat: 'Places' },
  { a: 'Farm', b: 'Ranch', cat: 'Places' },
  { a: 'Cave', b: 'Mine', cat: 'Places' },
  { a: 'Desert', b: 'Savanna', cat: 'Places' },
  { a: 'Forest', b: 'Jungle', cat: 'Places' },
  { a: 'Mountain', b: 'Volcano', cat: 'Places' },
  { a: 'River', b: 'Lake', cat: 'Places' },
  { a: 'Ocean', b: 'Sea', cat: 'Places' },
  { a: 'Island', b: 'Peninsula', cat: 'Places' },
  { a: 'City', b: 'Village', cat: 'Places' },
  { a: 'Bakery', b: 'Deli', cat: 'Places' },
  { a: 'Barber', b: 'Hair salon', cat: 'Places' },
  { a: 'Hospital', b: 'Clinic', cat: 'Places' },
  { a: 'Concert', b: 'Festival', cat: 'Places' },
  { a: 'Wedding', b: 'Birthday party', cat: 'Places' },
  { a: 'Laundromat', b: 'Dry cleaner', cat: 'Places' },
  { a: 'Gas station', b: 'Car wash', cat: 'Places' },
  { a: 'Lighthouse', b: 'Windmill', cat: 'Places' },
  { a: 'Playground', b: 'Park', cat: 'Places' },
  { a: 'Bridge', b: 'Tunnel', cat: 'Places' },
  { a: 'Harbor', b: 'Marina', cat: 'Places' },
  { a: 'Attic', b: 'Basement', cat: 'Places' },
  { a: 'Balcony', b: 'Terrace', cat: 'Places' },
  { a: 'Kitchen', b: 'Pantry', cat: 'Places' },
  { a: 'Elevator', b: 'Escalator', cat: 'Places' },

  // Objects
  { a: 'Umbrella', b: 'Raincoat', cat: 'Objects' },
  { a: 'Sunglasses', b: 'Eyeglasses', cat: 'Objects' },
  { a: 'Clock', b: 'Watch', cat: 'Objects' },
  { a: 'Book', b: 'Magazine', cat: 'Objects' },
  { a: 'Pencil', b: 'Pen', cat: 'Objects' },
  { a: 'Paintbrush', b: 'Marker', cat: 'Objects' },
  { a: 'Backpack', b: 'Suitcase', cat: 'Objects' },
  { a: 'Wallet', b: 'Purse', cat: 'Objects' },
  { a: 'Mirror', b: 'Window', cat: 'Objects' },
  { a: 'Candle', b: 'Lamp', cat: 'Objects' },
  { a: 'Flashlight', b: 'Lantern', cat: 'Objects' },
  { a: 'Pillow', b: 'Cushion', cat: 'Objects' },
  { a: 'Sofa', b: 'Bench', cat: 'Objects' },
  { a: 'Hammer', b: 'Mallet', cat: 'Objects' },
  { a: 'Ladder', b: 'Stairs', cat: 'Objects' },
  { a: 'Balloon', b: 'Kite', cat: 'Objects' },
  { a: 'Doll', b: 'Puppet', cat: 'Objects' },
  { a: 'Puzzle', b: 'Board game', cat: 'Objects' },
  { a: 'Guitar', b: 'Ukulele', cat: 'Objects' },
  { a: 'Piano', b: 'Keyboard', cat: 'Objects' },
  { a: 'Drum', b: 'Tambourine', cat: 'Objects' },
  { a: 'Trumpet', b: 'Trombone', cat: 'Objects' },
  { a: 'Violin', b: 'Cello', cat: 'Objects' },
  { a: 'Harmonica', b: 'Accordion', cat: 'Objects' },
  { a: 'Radio', b: 'Podcast', cat: 'Objects' },
  { a: 'Camera', b: 'Binoculars', cat: 'Objects' },
  { a: 'Toothbrush', b: 'Hairbrush', cat: 'Objects' },
  { a: 'Soap', b: 'Shampoo', cat: 'Objects' },
  { a: 'Toothpaste', b: 'Mouthwash', cat: 'Objects' },
  { a: 'Needle', b: 'Thread', cat: 'Objects' },
  { a: 'Button', b: 'Zipper', cat: 'Objects' },
  { a: 'Chair', b: 'Stool', cat: 'Objects' },
  { a: 'Desk', b: 'Table', cat: 'Objects' },
  { a: 'Door', b: 'Gate', cat: 'Objects' },
  { a: 'Rug', b: 'Carpet', cat: 'Objects' },
  { a: 'Curtain', b: 'Blind', cat: 'Objects' },
  { a: 'Knife', b: 'Fork', cat: 'Objects' },
  { a: 'Plate', b: 'Bowl', cat: 'Objects' },
  { a: 'Mug', b: 'Cup', cat: 'Objects' },
  { a: 'Calendar', b: 'Diary', cat: 'Objects' },
  { a: 'Envelope', b: 'Stamp', cat: 'Objects' },
  { a: 'Sneakers', b: 'Sandals', cat: 'Objects' },
  { a: 'Hoodie', b: 'Sweater', cat: 'Objects' },
  { a: 'Coat', b: 'Jacket', cat: 'Objects' },
  { a: 'Broom', b: 'Mop', cat: 'Objects' },
  { a: 'Globe', b: 'Map', cat: 'Objects' },
  { a: 'Match', b: 'Lighter', cat: 'Objects' },

  // Tech
  { a: 'Smartphone', b: 'Tablet', cat: 'Tech' },
  { a: 'Laptop', b: 'Desktop', cat: 'Tech' },
  { a: 'Television', b: 'Monitor', cat: 'Tech' },
  { a: 'Headphones', b: 'Earbuds', cat: 'Tech' },
  { a: 'Charger', b: 'Battery', cat: 'Tech' },
  { a: 'Remote control', b: 'Gamepad', cat: 'Tech' },
  { a: 'Internet', b: 'Wi-Fi', cat: 'Tech' },
  { a: 'Robot', b: 'AI', cat: 'Tech' },
  { a: 'Speaker', b: 'Microphone', cat: 'Tech' },
  { a: 'USB stick', b: 'Hard drive', cat: 'Tech' },
  { a: 'Emoji', b: 'Sticker', cat: 'Tech' },
  { a: 'Password', b: 'PIN', cat: 'Tech' },

  // Sports & Games
  { a: 'Football', b: 'Rugby', cat: 'Sports & Games' },
  { a: 'Basketball', b: 'Handball', cat: 'Sports & Games' },
  { a: 'Tennis', b: 'Badminton', cat: 'Sports & Games' },
  { a: 'Table tennis', b: 'Squash', cat: 'Sports & Games' },
  { a: 'Golf', b: 'Mini golf', cat: 'Sports & Games' },
  { a: 'Swimming', b: 'Diving', cat: 'Sports & Games' },
  { a: 'Boxing', b: 'Wrestling', cat: 'Sports & Games' },
  { a: 'Karate', b: 'Judo', cat: 'Sports & Games' },
  { a: 'Yoga', b: 'Pilates', cat: 'Sports & Games' },
  { a: 'Chess', b: 'Checkers', cat: 'Sports & Games' },
  { a: 'Poker', b: 'Blackjack', cat: 'Sports & Games' },
  { a: 'Bowling', b: 'Skittles', cat: 'Sports & Games' },
  { a: 'Fishing', b: 'Hunting', cat: 'Sports & Games' },
  { a: 'Camping', b: 'Glamping', cat: 'Sports & Games' },
  { a: 'Skiing', b: 'Snowboarding', cat: 'Sports & Games' },
  { a: 'Skating', b: 'Skateboarding', cat: 'Sports & Games' },
  { a: 'Surfing', b: 'Sailing', cat: 'Sports & Games' },
  { a: 'Dancing', b: 'Gymnastics', cat: 'Sports & Games' },
  { a: 'Karaoke', b: 'Choir', cat: 'Sports & Games' },
  { a: 'Painting', b: 'Drawing', cat: 'Sports & Games' },
  { a: 'Photography', b: 'Filming', cat: 'Sports & Games' },
  { a: 'Baking', b: 'Cooking', cat: 'Sports & Games' },
  { a: 'Vacation', b: 'Staycation', cat: 'Sports & Games' },
  { a: 'Meeting', b: 'Party', cat: 'Sports & Games' },
  { a: 'Exam', b: 'Quiz', cat: 'Sports & Games' },
  { a: 'Marathon', b: 'Sprint', cat: 'Sports & Games' },
  { a: 'Referee', b: 'Umpire', cat: 'Sports & Games' },
  { a: 'Medal', b: 'Trophy', cat: 'Sports & Games' },
  { a: 'Frisbee', b: 'Boomerang', cat: 'Sports & Games' },
  { a: 'Trampoline', b: 'Bounce house', cat: 'Sports & Games' },
  { a: 'Scrabble', b: 'Crossword', cat: 'Sports & Games' },
  { a: 'Hide and seek', b: 'Tag', cat: 'Sports & Games' },

  // Jobs
  { a: 'Doctor', b: 'Nurse', cat: 'Jobs' },
  { a: 'Teacher', b: 'Professor', cat: 'Jobs' },
  { a: 'Police officer', b: 'Security guard', cat: 'Jobs' },
  { a: 'Chef', b: 'Waiter', cat: 'Jobs' },
  { a: 'Pilot', b: 'Flight attendant', cat: 'Jobs' },
  { a: 'Actor', b: 'Stunt double', cat: 'Jobs' },
  { a: 'Author', b: 'Journalist', cat: 'Jobs' },
  { a: 'Detective', b: 'Spy', cat: 'Jobs' },
  { a: 'Clown', b: 'Mime', cat: 'Jobs' },
  { a: 'Manager', b: 'Supervisor', cat: 'Jobs' },
  { a: 'Nun', b: 'Monk', cat: 'Jobs' },
  { a: 'Farmer', b: 'Shepherd', cat: 'Jobs' },
  { a: 'Lifeguard', b: 'Coast guard', cat: 'Jobs' },
  { a: 'Firefighter', b: 'Paramedic', cat: 'Jobs' },
  { a: 'Astronaut', b: 'Astronomer', cat: 'Jobs' },
  { a: 'Painter', b: 'Sculptor', cat: 'Jobs' },
  { a: 'Mechanic', b: 'Engineer', cat: 'Jobs' },
  { a: 'Judge', b: 'Lawyer', cat: 'Jobs' },
  { a: 'Bartender', b: 'Barista', cat: 'Jobs' },
  { a: 'Tailor', b: 'Fashion designer', cat: 'Jobs' },
  { a: 'Janitor', b: 'Cleaner', cat: 'Jobs' },

  // Nature
  { a: 'Sun', b: 'Moon', cat: 'Nature' },
  { a: 'Rain', b: 'Snow', cat: 'Nature' },
  { a: 'Thunder', b: 'Lightning', cat: 'Nature' },
  { a: 'Fog', b: 'Mist', cat: 'Nature' },
  { a: 'Wind', b: 'Storm', cat: 'Nature' },
  { a: 'Rainbow', b: 'Sunrise', cat: 'Nature' },
  { a: 'Fire', b: 'Lava', cat: 'Nature' },
  { a: 'Earthquake', b: 'Avalanche', cat: 'Nature' },
  { a: 'Tornado', b: 'Hurricane', cat: 'Nature' },
  { a: 'Wave', b: 'Tsunami', cat: 'Nature' },
  { a: 'Glacier', b: 'Iceberg', cat: 'Nature' },
  { a: 'Star', b: 'Planet', cat: 'Nature' },
  { a: 'Comet', b: 'Meteor', cat: 'Nature' },
  { a: 'Drought', b: 'Flood', cat: 'Nature' },
  { a: 'Eclipse', b: 'Blackout', cat: 'Nature' },
  { a: 'Tide', b: 'Current', cat: 'Nature' },
  { a: 'Pond', b: 'Puddle', cat: 'Nature' },
  { a: 'Hill', b: 'Valley', cat: 'Nature' },
  { a: 'Swamp', b: 'Marsh', cat: 'Nature' },
  { a: 'Canyon', b: 'Gorge', cat: 'Nature' },
  { a: 'Waterfall', b: 'Rapids', cat: 'Nature' },
  { a: 'Dawn', b: 'Dusk', cat: 'Nature' },

  // Transport
  { a: 'Car', b: 'Motorcycle', cat: 'Transport' },
  { a: 'Bicycle', b: 'Scooter', cat: 'Transport' },
  { a: 'Airplane', b: 'Helicopter', cat: 'Transport' },
  { a: 'Ship', b: 'Boat', cat: 'Transport' },
  { a: 'Bus', b: 'Tram', cat: 'Transport' },
  { a: 'Ambulance', b: 'Fire truck', cat: 'Transport' },
  { a: 'Tractor', b: 'Bulldozer', cat: 'Transport' },
  { a: 'Submarine', b: 'Spaceship', cat: 'Transport' },
  { a: 'Taxi', b: 'Limo', cat: 'Transport' },
  { a: 'Sailboat', b: 'Yacht', cat: 'Transport' },
  { a: 'Canoe', b: 'Kayak', cat: 'Transport' },

  // Entertainment
  { a: 'Cartoon', b: 'Anime', cat: 'Entertainment' },
  { a: 'Comedy', b: 'Horror', cat: 'Entertainment' },
  { a: 'Opera', b: 'Musical', cat: 'Entertainment' },
  { a: 'Ballet', b: 'Ballroom', cat: 'Entertainment' },
  { a: 'Reality TV', b: 'Documentary', cat: 'Entertainment' },
  { a: 'Joke', b: 'Riddle', cat: 'Entertainment' },
  { a: 'Magic show', b: 'Circus', cat: 'Entertainment' },
  { a: 'Sitcom', b: 'Soap opera', cat: 'Entertainment' },
  { a: 'Superhero', b: 'Supervillain', cat: 'Entertainment' },
  { a: 'Werewolf', b: 'Vampire', cat: 'Entertainment' },
  { a: 'Ghost', b: 'Zombie', cat: 'Entertainment' },
  { a: 'Band', b: 'Orchestra', cat: 'Entertainment' },

  // Everyday life
  { a: 'Halloween', b: 'Carnival', cat: 'Everyday life' },
  { a: 'Kiss', b: 'Hug', cat: 'Everyday life' },
  { a: 'Handshake', b: 'High five', cat: 'Everyday life' },
  { a: 'Argument', b: 'Debate', cat: 'Everyday life' },
  { a: 'Apology', b: 'Excuse', cat: 'Everyday life' },
  { a: 'Secret', b: 'Rumor', cat: 'Everyday life' },
  { a: 'Dream', b: 'Nightmare', cat: 'Everyday life' },
  { a: 'Monday', b: 'Friday', cat: 'Everyday life' },
  { a: 'Winter', b: 'Summer', cat: 'Everyday life' },
  { a: 'Morning', b: 'Night', cat: 'Everyday life' },
];

const GUESS_SECONDS = 30; // the caught impostor's last-chance timer

const normalize = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

// Word pools for the medium/hard difficulties: every word of a category, and
// every word of the pack.
const WORDS_BY_CAT = new Map();
for (const p of PROMPTS) {
  if (!WORDS_BY_CAT.has(p.cat)) WORDS_BY_CAT.set(p.cat, []);
  WORDS_BY_CAT.get(p.cat).push(p.a, p.b);
}
const ALL_WORDS = PROMPTS.flatMap((p) => [p.a, p.b]);

// Draw the two words for a round according to the difficulty setting.
// easy: a curated pair. medium: any two words of one category. hard: any two
// words of the whole pack. Distinct indices are picked without a loop so a
// constant rng (tests) can never spin. Shared with Impostor - questions.
export function drawPair(rng, difficulty) {
  const at = (arr) => Math.floor(rng() * arr.length);
  const twoFrom = (pool) => {
    const i = Math.floor(rng() * pool.length);
    let j = Math.floor(rng() * (pool.length - 1));
    if (j >= i) j += 1; // distinct, no loop
    return [pool[i], pool[j]];
  };
  if (difficulty === 'hard') {
    const [a, b] = twoFrom(ALL_WORDS);
    return { a, b, cat: 'Mixed' };
  }
  if (difficulty === 'medium') {
    const cats = [...WORDS_BY_CAT.keys()];
    const cat = cats[at(cats)];
    const [a, b] = twoFrom(WORDS_BY_CAT.get(cat));
    return { a, b, cat };
  }
  const p = PROMPTS[at(PROMPTS)];
  return { a: p.a, b: p.b, cat: p.cat };
}

export function create(ctx) {
  const session = new Impostor(ctx);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

class Impostor {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'settings'; // settings | clues | turns | play | vote | guess | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.rng = typeof ctx.rng === 'function' ? ctx.rng : Math.random;
    this.order = []; // seated player ids (voting pool)
    this.seated = new Set();
    this.everSeated = new Set(); // ids that were seated — reconnects re-seat them
    this.pair = null; // PROMPTS entry for this round
    this.crewWord = null; // the side of the pair the crew was dealt
    this.impostorWord = null; // the other side — the impostor's word
    this.impostor = null; // player id; secret until the round is over
    this.words = new Map(); // id -> assigned word (a for crew, b for the impostor)
    this.clues = new Map(); // id -> submitted clue word (leavers keep theirs)
    this.clueOrder = []; // 'one' mode: shuffled ids — the turn order for clues
    this.clueTurnIdx = -1; // index into clueOrder of the current turn
    this.clueTurn = null; // 'one' mode: whose turn it is to give a clue
    this.missed = new Set(); // 'one' mode: ids whose turn elapsed without a clue
    this.revealOrder = []; // ids in the order their clues became public
    this.callVotes = new Set(); // ids calling for the impostor vote (majority starts it)
    this.votes = new Map(); // voter id -> suspect id (vote phase)
    this.accused = null; // the caught impostor during guess
    this.result = null;
    this.log = []; // recent public events, oldest first
    this.names = new Map(); // id -> last known name (for log lines)
    this.roundTimer = new GameTimer();
    this.clueTimer = new GameTimer();
    this.guessTimer = new GameTimer();
  }

  // ---------- session lifecycle ----------

  start() {
    this.ctx.sendViews(); // initial settings views
  }

  action(player, msg) {
    switch (msg.action) {
      case 'setSettings': return this.actionSettings(msg);
      case 'ready': return this.actionReady(player);
      case 'clue': return this.actionClue(player, msg);
      case 'accuse': return this.actionAccuse(player);
      case 'vote': return this.actionVote(player, msg);
      case 'guess': return this.actionGuess(player, msg);
      case 'giveUp': return this.actionGiveUp(player);
      default: return false;
    }
  }

  // ---------- settings phase ----------

  actionSettings(msg) {
    if (this.phase !== 'settings') return false;
    const patch = msg.settings && typeof msg.settings === 'object' ? msg.settings : msg;
    Object.assign(this.settings, clampSettings(patch, this.settings));
    return true; // manager re-sends views to everyone
  }

  actionReady(player) {
    if (this.phase !== 'settings') return false;
    this.readyGate.toggle(player.id);
    if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) this.startGame();
    return true;
  }

  startGame() {
    const roster = this.ctx.players();
    if (roster.length < meta.minPlayers) return; // wait for more players
    this.order = roster.map((p) => p.id);
    this.seated = new Set(this.order);
    this.everSeated = new Set(this.order);
    for (const p of roster) this.names.set(p.id, p.name);
    this.pair = drawPair(this.rng, this.settings.difficulty);
    // Which side of the pair the crew gets is randomized — otherwise regulars
    // learn that the first word is always the crew's.
    const flip = Math.floor(this.rng() * 2) === 1;
    this.crewWord = flip ? this.pair.b : this.pair.a;
    this.impostorWord = flip ? this.pair.a : this.pair.b;
    this.impostor = shuffle([...this.order], this.rng)[0];
    this.words = new Map();
    for (const id of this.order) this.words.set(id, id === this.impostor ? this.impostorWord : this.crewWord);
    this.clues.clear();
    this.revealOrder = [];
    this.missed = new Set();
    this.callVotes.clear();
    this.clueOrder = shuffle([...this.order], this.rng);
    this.clueTurnIdx = -1;
    this.clueTurn = null;
    this.votes.clear();
    this.accused = null;
    this.result = null;
    this.log = [];
    this.phase = 'clues';
    this.addLog('Everyone has a word — one of you has a different one. Submit your one-word clue!');
    if (this.settings.revealMode === 'one') this.startTurns();
    else this.armClueTimer();
    this.armRoundTimer();
  }

  // ---------- timers ----------

  armClueTimer() {
    this.clueTimer.arm(
      this.settings.clueSeconds > 0 ? this.settings.clueSeconds * 1000 : 0,
      () => this.phase === 'clues',
      () => {
        this.allCluesIn();
        this.ctx.sendViews();
      },
    );
  }

  // 'one' mode: per-player turn timer. Letting it run out skips the player —
  // no second slot.
  armTurnTimer() {
    const id = this.clueTurn;
    this.clueTimer.arm(
      this.settings.clueSeconds > 0 ? this.settings.clueSeconds * 1000 : 0,
      () => this.phase === 'turns' && this.clueTurn === id,
      () => {
        this.missed.add(id);
        this.addLog(`${this.name(id)} ran out of time — no clue.`);
        this.advanceTurn();
        this.ctx.sendViews();
      },
    );
  }

  armRoundTimer() {
    const ms = Number.isFinite(this.ctx.roundSeconds) // tests inject short rounds
      ? this.ctx.roundSeconds * 1000
      : this.settings.roundMinutes * 60000;
    this.roundTimer.arm(
      ms,
      () => ['clues', 'turns', 'play', 'vote'].includes(this.phase),
      () => this.finish({ impostorWon: true, impostorCaught: false, reason: 'time' }),
    );
  }

  // ---------- clue phase ('all' mode: simultaneous secret submission) ----------

  actionClue(player, msg) {
    if (!this.seated.has(player.id)) return false;
    const clue = sanitizeSecretWord(msg.clue);
    if (!clue) return false;
    if (this.phase === 'clues') {
      if (this.clues.has(player.id)) return false; // one clue per player
      this.clues.set(player.id, clue);
      if (this.seated.size > 0 && [...this.seated].every((pid) => this.clues.has(pid))) this.allCluesIn();
      return true;
    }
    if (this.phase === 'turns') {
      if (player.id !== this.clueTurn || this.clues.has(player.id)) return false;
      this.clues.set(player.id, clue);
      this.revealOrder.push(player.id); // public the moment it is given
      this.clueTimer.clear();
      this.advanceTurn();
      return true;
    }
    return false;
  }

  // Every seated player has a clue in (or the timer ran out) — 'all' mode is
  // done: everything becomes public at once.
  allCluesIn() {
    this.clueTimer.clear();
    this.revealOrder = shuffle([...this.clues.keys()], this.rng);
    this.phase = 'play';
    this.addLog('All clues are in — discuss! Someone call the vote when ready.');
  }

  // ---------- clue turns ('one' mode: submit + reveal in turn order) ----------

  startTurns() {
    this.phase = 'turns';
    this.addLog('The clues come one at a time — listen closely, later players have heard yours…');
    this.advanceTurn();
  }

  advanceTurn() {
    // Next seated player who neither gave a clue nor missed their slot.
    for (let i = 1; i <= this.clueOrder.length; i++) {
      const idx = (this.clueTurnIdx + i) % this.clueOrder.length;
      const id = this.clueOrder[idx];
      if (this.seated.has(id) && !this.clues.has(id) && !this.missed.has(id)) {
        this.clueTurnIdx = idx;
        this.clueTurn = id;
        this.armTurnTimer();
        return;
      }
    }
    this.clueTurn = null;
    this.finishTurns();
  }

  finishTurns() {
    this.clueTimer.clear();
    this.clueTurn = null;
    this.phase = 'play';
    this.addLog('All clues given — discuss! Someone call the vote when ready.');
  }

  // ---------- play phase: calling the vote (itself a vote) ----------

  // A lone player can't force the impostor vote: a majority of the seated
  // table must call for it. Calling again takes the call back.
  callNeeded() {
    return Math.floor(this.seated.size / 2) + 1;
  }

  startVote() {
    this.callVotes.clear();
    this.phase = 'vote';
    this.votes.clear();
    this.addLog('The table called the vote — pick the impostor!');
  }

  actionAccuse(player) {
    if (this.phase !== 'play' || !this.seated.has(player.id)) return false;
    if (this.callVotes.has(player.id)) this.callVotes.delete(player.id);
    else this.callVotes.add(player.id);
    if (this.callVotes.size >= this.callNeeded()) {
      this.startVote();
      return true;
    }
    this.addLog(`${this.name(player.id)} called for the vote (${this.callVotes.size}/${this.callNeeded()}).`);
    return true;
  }

  // ---------- vote phase ----------

  actionVote(player, msg) {
    if (this.phase !== 'vote' || !this.seated.has(player.id)) return false;
    const suspect = msg.suspect;
    if (typeof suspect !== 'string' || !this.seated.has(suspect) || suspect === player.id) return false;
    this.votes.set(player.id, suspect);
    if (this.order.length > 0 && this.order.every((pid) => this.votes.has(pid))) this.resolveVote();
    return true;
  }

  resolveVote() {
    const tally = new Map();
    for (const target of this.votes.values()) tally.set(target, (tally.get(target) || 0) + 1);
    let top = null;
    let topN = 0;
    let tie = false;
    for (const [id, n] of tally) {
      if (n > topN) {
        top = id;
        topN = n;
        tie = false;
      } else if (n === topN) tie = true;
    }
    this.addLog(`The votes: ${[...this.votes].map(([voter, t]) => `${this.name(voter)} → ${this.name(t)}`).join(', ')}.`);
    if (!top || tie) {
      this.addLog('The vote split — the impostor slips away.');
      return this.finish({ impostorWon: true, impostorCaught: false, reason: 'split' });
    }
    if (top !== this.impostor) {
      this.addLog(`The group accused ${this.name(top)} — not the impostor.`);
      return this.finish({ impostorWon: true, impostorCaught: false, reason: 'wrong' });
    }
    // Caught! One last chance to guess the crew's word.
    this.accused = top;
    this.phase = 'guess';
    this.roundTimer.clear(); // the round is decided — the impostor gets a fixed window
    this.addLog(`${this.name(top)} is the impostor — one guess at the crew word to steal the win!`);
    const secs = Number.isFinite(this.ctx.guessSeconds) ? this.ctx.guessSeconds : GUESS_SECONDS; // tests
    this.guessTimer.arm(
      secs * 1000,
      () => this.phase === 'guess',
      () => {
        this.addLog('The impostor ran out of time.');
        this.finish({ impostorWon: false, impostorCaught: true, reason: 'caught-wrong' });
      },
    );
  }

  // ---------- guess phase ----------

  actionGuess(player, msg) {
    if (this.phase !== 'guess' || player.id !== this.accused) return false;
    const guess = sanitizeSecretWord(msg.word);
    if (!guess) return false;
    if (normalize(guess) === normalize(this.crewWord)) {
      this.finish({ impostorWon: true, impostorCaught: true, reason: 'caught-right', guess });
    } else {
      this.finish({ impostorWon: false, impostorCaught: true, reason: 'caught-wrong', guess: guess.slice(0, 40) });
    }
    return true;
  }

  actionGiveUp(player) {
    if (this.phase !== 'guess' || player.id !== this.accused) return false;
    this.finish({ impostorWon: false, impostorCaught: true, reason: 'caught-wrong' });
    return true;
  }

  // ---------- end ----------

  finish({ impostorWon, impostorCaught, reason, guess = null }) {
    if (this.phase === 'over') return;
    this.roundTimer.clear();
    this.clueTimer.clear();
    this.guessTimer.clear();
    this.callVotes.clear();
    const winners = impostorWon ? [this.impostor] : this.order.filter((id) => id !== this.impostor);
    this.result = {
      impostorWon,
      impostorCaught,
      reason,
      guess,
      crewWord: this.crewWord,
      impostorWord: this.impostorWord,
      category: this.pair.cat,
      impostor: this.impostor,
      clues: this.revealOrder
        .map((id) => ({ id, name: this.names.get(id) ?? null, clue: this.clues.get(id) ?? null }))
        .filter((c) => c.clue),
      winners,
    };
    this.phase = 'over';
    if (reason === 'time') this.addLog('Time ran out — the impostor gets away.');
    else if (reason === 'fled' && !impostorWon) this.addLog('The impostor fled — the crew wins by default.');
    else if (reason === 'split') this.addLog('The vote split — the impostor slips away.');
    else if (impostorWon) this.addLog(`${this.name(this.impostor)} was caught but guessed the crew word (${this.crewWord}) — impostor wins!`);
    else if (guess) this.addLog(`${this.name(this.impostor)} guessed "${guess}" — wrong. The crew word was ${this.crewWord}.`);
    else this.addLog(`The impostor was caught. The crew word was ${this.crewWord}.`);
    this.ctx.sendViews(); // final views first (reveal)…
    this.ctx.end(); // …then the results screen takes over
  }

  // ---------- joiners & leavers ----------

  playerJoined(player) {
    this.names.set(player.id, player.name);
    if (this.phase === 'settings') {
      this.readyGate.drop(player.id); // newcomers must ready up themselves
      return;
    }
    if (this.phase === 'over') return;
    // A reconnecting seated player gets their seat (and word) back; brand-new
    // joiners spectate until the next round.
    if (this.everSeated.has(player.id) && !this.seated.has(player.id)) {
      this.order.push(player.id);
      this.seated.add(player.id);
      this.addLog(`${player.name} is back.`);
      // Their clue may be the missing one.
      if (this.phase === 'clues' && this.seated.size > 0 && [...this.seated].every((pid) => this.clues.has(pid))) {
        this.allCluesIn();
      }
    }
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.ctx.players().length === 0) {
      return this.ctx.abort('Impostor cancelled — everyone left.');
    }
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      return;
    }
    const idx = this.order.indexOf(id);
    if (idx !== -1) {
      this.order.splice(idx, 1);
      this.seated.delete(id);
    }
    this.callVotes.delete(id);
    for (const [voter, target] of [...this.votes]) {
      if (voter === id || target === id) this.votes.delete(voter);
    }
    // The impostor leaving ends the round — the crew wins by default.
    if (id === this.impostor) {
      return this.finish({ impostorWon: false, impostorCaught: false, reason: 'fled' });
    }
    // With one seat gone the majority may already be reached.
    if (this.phase === 'play' && this.callVotes.size >= this.callNeeded()) this.startVote();
    if (this.phase === 'turns' && id === this.clueTurn) {
      this.advanceTurn(); // the leaver's turn passes to the next player
    }
    if (this.phase === 'vote' && this.order.length > 0 && this.order.every((pid) => this.votes.has(pid))) {
      return this.resolveVote();
    }
    if (this.phase === 'clues' && this.seated.size > 0 && [...this.seated].every((pid) => this.clues.has(pid))) {
      this.allCluesIn();
    }
    if (this.order.length < meta.minPlayers) {
      return this.ctx.abort('Impostor cancelled — too few players left.');
    }
  }

  // ---------- views ----------

  // Per-player view. A player is sent ONLY their own word; the impostor flag
  // is sent only when `impostorKnows` is on (otherwise the impostor's view is
  // shaped exactly like a crew view). The impostor's identity is sent to no
  // one until the round is over. Spectators (mid-round joiners) get no word.
  // Re-arm the timers a migration froze (clue window, round clock, guess).
  resume() {
    if (this.phase === 'clues' && this.clueTimer.deadline) {
      this.clueTimer.rearm(() => this.phase === 'clues', () => {
        this.allCluesIn();
        this.ctx.sendViews();
      });
    } else if (this.phase === 'turns' && this.clueTimer.deadline) {
      const id = this.clueTurn;
      this.clueTimer.rearm(() => this.phase === 'turns' && this.clueTurn === id, () => {
        this.missed.add(id);
        this.addLog(`${this.name(id)} ran out of time — no clue.`);
        this.advanceTurn();
        this.ctx.sendViews();
      });
    }
    if (['clues', 'turns', 'play', 'vote'].includes(this.phase) && this.roundTimer.deadline) {
      this.roundTimer.rearm(
        () => ['clues', 'turns', 'play', 'vote'].includes(this.phase),
        () => this.finish({ impostorWon: true, impostorCaught: false, reason: 'time' }),
      );
    }
    if (this.phase === 'guess' && this.guessTimer.deadline) {
      this.guessTimer.rearm(() => this.phase === 'guess', () => {
        this.addLog('The impostor ran out of time.');
        this.finish({ impostorWon: false, impostorCaught: true, reason: 'caught-wrong' });
      });
    }
  }

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      settings: { ...this.settings },
    };
    if (this.phase === 'settings') {
      return { ...base, ready: this.readyGate.toObject(), players: this.ctx.players().length };
    }
    const rosterIds = this.ctx.players().map((p) => p.id);
    const common = {
      ...base,
      players: this.order.map((pid) => ({ id: pid, name: this.names.get(pid) ?? null })),
      spectators: rosterIds.filter((pid) => !this.seated.has(pid)).map((pid) => ({ id: pid })),
      log: this.log.slice(-10),
      // 'clues' mode: everyone types their clue word at once — the turn holds
      // for whoever has not submitted yet. 'one' mode: the player currently
      // giving a clue holds it. The vote waits on the whole table; the
      // last-chance guess belongs to the caught impostor.
      turn: this.phase === 'clues'
        ? [...this.seated].filter((pid) => !this.clues.has(pid))
        : this.phase === 'turns' ? this.clueTurn
        : this.phase === 'vote' ? [...this.order]
        : this.phase === 'guess' ? [this.accused]
        : null,
    };
    if (this.phase === 'over') {
      return { ...common, result: this.result };
    }

    const isSeated = this.seated.has(id);
    const out = {
      ...common,
      role: !isSeated
        ? 'spectator'
        : this.settings.impostorKnows && id === this.impostor ? 'impostor' : 'crew',
      word: isSeated ? this.words.get(id) ?? null : null,
    };
    // The category sits above the word on the role card (easy/medium only —
    // in hard mode the two words' categories can differ, so it would hint).
    if (isSeated && this.settings.difficulty !== 'hard') out.category = this.pair.cat;
    const publicClues = () => this.revealOrder
      .map((pid) => ({ id: pid, name: this.names.get(pid) ?? null, clue: this.clues.get(pid) ?? null }))
      .filter((c) => c.clue);
    if (this.phase === 'clues') {
      out.submitted = [...this.seated].filter((pid) => this.clues.has(pid));
      out.deadline = this.clueTimer.deadline || undefined;
    } else if (this.phase === 'turns') {
      out.clues = publicClues(); // clues already given — each was public at once
      out.turn = this.clueTurn; // drives the roster turn badge
      out.isMyTurn = this.clueTurn === id;
      out.deadline = this.clueTimer.deadline || undefined; // per-turn timer
    } else {
      out.clues = publicClues();
      out.deadline = this.roundTimer.deadline || undefined;
      if (this.phase === 'vote') {
        out.voted = [...this.votes.keys()];
        out.myVote = this.votes.get(id) ?? null;
      }
      if (this.phase === 'play') out.called = [...this.callVotes];
      if (this.phase === 'guess') {
        out.accused = this.accused;
        out.deadline = this.guessTimer.deadline || undefined; // the guess window is the clock now
      }
    }
    return out;
  }

  addLog(text) {
    this.log.push(text);
    if (this.log.length > 40) this.log.shift();
  }

  name(id) {
    return this.names.get(id) || 'Someone';
  }
}
